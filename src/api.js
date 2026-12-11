/**
 * REST API + 日程 tick 调度循环（契约 §7 / §8）
 * - 全部端点集中在此文件，server.js 只负责静态资源与入口
 * - 写操作统一：store.update → 返回 { state, runtime } 并由 store 订阅者广播 SSE state
 * - tick(now) 导出供测试/调试手动推进
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

import {
  buildTemplateSchedules,
  isValidDateKey,
  newId,
  normalizeAiSettings,
  normalizeFormalBell,
  normalizeState,
  normalizeTime,
  SCHEDULE_TEMPLATES,
  toClientState,
  TYPE_DEFAULT_BELL,
} from './core/state.js';
import { auditSchedules, generateTimetableRows } from './core/timetable.js';
import { createAiService } from './ai/service.js';
import {
  dateKey,
  dueItems,
  GRACE_SECONDS,
  markFired,
  nextOccurrences,
  shiftTime,
  todayPlan,
} from './core/scheduler.js';
import { TEST_BELL_ID } from './core/catalog.js';
import { hashPin } from './auth.js';
import { addLog } from './store.js';
import { buildAnnounceText, createXiaomiTts } from './xiaomi/tts.js';

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_TICK_MS = 1000;

const UPLOAD_EXT_MIME = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};
const ALLOWED_UPLOAD_EXT = new Set(Object.keys(UPLOAD_EXT_MIME));
const ALLOWED_CONTENT_TYPES = new Set([
  '',
  'audio/mpeg',
  'audio/mp3',
  'audio/x-mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/ogg',
  'audio/x-ogg',
  'audio/flac',
  'audio/x-flac',
  'application/octet-stream',
  'binary/octet-stream',
]);

const SETTINGS_WRITABLE_KEYS = [
  'schoolName',
  'consoleName',
  'timezone',
  'defaultVolume',
  'muteAll',
  'dryRun',
  'localFallback',
  'autoDiscover',
  'preferMp3',
  'theme',
  'xiaomiTts',
  'formalBell',
  'ai',
];

/** API 业务错误（会被转成统一错误 JSON） */
export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

function badRequest(code, message, status = 400) {
  return new ApiError(status, code, message);
}

/* ------------------------------------------------------------------ */
/* 运行时快照                                                          */
/* ------------------------------------------------------------------ */

/**
 * 构造下发/落库之外的实时 runtime（契约 §5/§7）
 * @param {object} state 服务端完整状态
 * @param {{serverInfo?:object, presence?:object, tickMs?:number, now?:Date|number}} [ctx]
 */
export function buildRuntime(state, ctx = {}) {
  const nowRaw = ctx.now;
  const now = nowRaw instanceof Date ? nowRaw : new Date(Number.isFinite(nowRaw) ? nowRaw : Date.now());
  const serverInfo = ctx.serverInfo || {};
  const startedAtMs = Number(serverInfo.startedAtMs) || Date.now();
  const presence = ctx.presence || null;
  return {
    server: {
      version: serverInfo.version || '1.0.0',
      node: process.version,
      platform: process.platform,
      port: Number(serverInfo.port) || 0,
      lanIp: serverInfo.lanIp || '',
      lanIps: Array.isArray(serverInfo.lanIps) ? [...serverInfo.lanIps] : [],
      extraPorts: Array.isArray(serverInfo.extraPorts) ? [...serverInfo.extraPorts] : [],
      mdnsHost: serverInfo.mdnsHost || '',
      httpsPort: Number(serverInfo.httpsPort) || 0,
      httpsReady: serverInfo.httpsReady === true,
      startedAt: serverInfo.startedAt || new Date(startedAtMs).toISOString(),
      uptimeMs: Math.max(0, Date.now() - startedAtMs),
    },
    now: now.toISOString(),
    nowMs: now.getTime(),
    today: todayPlan(state, now),
    next: nextOccurrences(state, now, 20),
    playing: state?.runtime?.playing || null,
    clients: presence && typeof presence.list === 'function' ? presence.list() : [],
    speakers: state?.runtime?.speakersStatus && typeof state.runtime.speakersStatus === 'object'
      ? state.runtime.speakersStatus
      : {},
    auth: { pinEnabled: Boolean(state?.settings?.pinHash) },
    scheduler: {
      lastTickAt: state?.runtime?.lastTickAt || '',
      tickMs: Number(ctx.tickMs) || DEFAULT_TICK_MS,
      graceSeconds: GRACE_SECONDS,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 请求工具                                                            */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  let text;
  try {
    text = JSON.stringify(payload);
  } catch {
    text = JSON.stringify({ error: { code: 'SERIALIZE_ERROR', message: '响应序列化失败' } });
    status = 500;
  }
  try {
    if (!res.headersSent) {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
      });
    }
    res.end(text);
  } catch {
    /* 客户端已断开 */
  }
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

function readBody(req, { limit = MAX_JSON_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      reject(error);
    };
    function onData(chunk) {
      size += chunk.length;
      if (size > limit) {
        fail(badRequest('PAYLOAD_TOO_LARGE', `请求体过大（上限 ${Math.round(limit / 1024 / 1024)}MB）`, 413));
        try {
          req.destroy();
        } catch {
          /* 忽略 */
        }
        return;
      }
      chunks.push(chunk);
    }
    req.on('data', onData);
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      fail(new ApiError(400, 'BAD_REQUEST', `读取请求失败：${error?.message || error}`));
    });
    req.on('aborted', () => {
      fail(new ApiError(400, 'BAD_REQUEST', '请求已中断'));
    });
  });
}

async function readJson(req) {
  const buffer = await readBody(req, { limit: MAX_JSON_BYTES });
  if (!buffer.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw badRequest('INVALID_JSON', '请求体不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return parsed;
}

function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip.slice(0, 60);
}

/* ------------------------------------------------------------------ */
/* 上传音频时长探测                                                     */
/* ------------------------------------------------------------------ */

/** 从 WAV 文件头精确计算时长（毫秒），失败返回 null */
function wavDurationMs(buffer) {
  try {
    if (buffer.length < 44) return null;
    if (buffer.toString('ascii', 0, 4) !== 'RIFF') return null;
    if (buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
    let byteRate = 0;
    let offset = 12;
    while (offset + 8 <= buffer.length) {
      const id = buffer.toString('ascii', offset, offset + 4);
      const size = buffer.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (id === 'fmt ' && size >= 16 && dataStart + 16 <= buffer.length) {
        byteRate = buffer.readUInt32LE(dataStart + 8);
      } else if (id === 'data' && byteRate > 0) {
        const bytes = Math.min(size, buffer.length - dataStart);
        return Math.round((bytes / byteRate) * 1000);
      }
      offset = dataStart + size + (size % 2);
    }
    return null;
  } catch {
    return null;
  }
}

/** 用 ffprobe 读取音频时长（不存在时返回 null） */
function ffprobeDurationMs(filePath) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } catch {
      resolve(null);
      return;
    }
    let output = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* 忽略 */
      }
      finish(null);
    }, 5000);
    if (typeof timer.unref === 'function') timer.unref();
    proc.stdout?.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    proc.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    proc.on('close', () => {
      clearTimeout(timer);
      const seconds = Number(String(output).trim());
      finish(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null);
    });
  });
}

/* ------------------------------------------------------------------ */
/* 调度 tick                                                            */
/* ------------------------------------------------------------------ */

/**
 * 创建调度器实例（每 tickMs 判定一次到点条目）
 * @param {{store:object, player:object, xiaomiTts?:object|null, onChange?:Function, tickMs?:number}} options
 */
export function createScheduler({ store, player, xiaomiTts = null, onChange = null, tickMs = DEFAULT_TICK_MS } = {}) {
  let timer = null;
  let busy = false;
  let stopped = false;

  async function runTick(nowInput) {
    if (busy || stopped) return null;
    busy = true;
    const now = nowInput instanceof Date ? new Date(nowInput.getTime()) : new Date(nowInput ?? Date.now());
    try {
      const state = store.state;
      state.runtime.lastTickAt = now.toISOString();
      const due = dueItems(state, now);
      if (!due.length) return null;

      const settings = state.settings || {};
      const ttsSettings = settings.xiaomiTts || {};
      const ttsReady = Boolean(xiaomiTts && xiaomiTts.status().configured);
      const ttsEnabled = ttsReady && ttsSettings.enabled === true;
      const dryRun = settings.dryRun === true;
      const hasSpeakers = (state.speakers || []).some((speaker) => speaker.enabled !== false);
      const muted = settings.muteAll === true;
      const playable = [];
      for (const item of due) {
        markFired(state, item.date, item.key);
        if (muted) {
          addLog(store, {
            type: 'play',
            level: 'info',
            result: 'skip',
            title: `${item.name} · ${item.bellName || '未知铃声'}`,
            detail: `已开启全局静音，本次不播放${item.late ? '（补播）' : ''}`,
            scheduleId: item.scheduleId || '',
            bellId: item.bellId,
            speakerIds: [],
            source: 'schedule',
          });
        } else {
          const bell = (state.bells || []).find((b) => b.id === item.bellId) || null;
          playable.push({ item, bell });
        }
      }
      // 先落盘「已触发」，避免播放耗时期间重复触发
      try {
        store.commit({ reason: 'tick' });
      } catch (error) {
        console.error('[TimeMane] 调度状态保存失败', error);
      }
      if (typeof onChange === 'function') {
        try {
          onChange('tick');
        } catch {
          /* 忽略广播异常 */
        }
      }

      // 同一次 tick 的多条按顺序执行，避免声音叠加
      for (const { item, bell } of playable) {
        if (stopped) break;
        const late = Boolean(item.late);
        // 音频链路的开启条件：
        // - 有可用音箱 → 走 DLNA
        // - 没有音箱但开了「本机声卡兜底」→ 用服务器声卡播放（不能因为开了语音播报就跳过！）
        // - 没音箱、没兜底、也没开语音播报 → 仍走音频链路，产生「没有可用的音箱」失败日志
        // 只有「没音箱 + 没兜底 + 开了语音播报」时，才只播报、不制造无音箱失败日志
        const localFallback = settings.localFallback === true;
        const wantAudio = hasSpeakers || localFallback || !ttsEnabled;
        if (wantAudio) {
          try {
            if (!bell) {
              addLog(store, {
                type: 'play',
                level: 'warn',
                result: 'fail',
                title: `${item.name} 播放失败`,
                detail: '日程引用的铃声不存在或已被删除',
                scheduleId: item.scheduleId || '',
                bellId: item.bellId,
                speakerIds: [],
                source: 'schedule',
              });
            } else {
              await player.play({
                bell,
                targets: item.targets,
                volume: item.volume,
                reason: item.name,
                source: 'schedule',
                scheduleId: item.scheduleId || '',
                late,
              });
            }
          } catch (error) {
            addLog(store, {
              type: 'error',
              level: 'error',
              result: 'fail',
              title: `${item.name} 播放异常`,
              detail: String(error?.message || error).slice(0, 300),
              scheduleId: item.scheduleId || '',
              bellId: item.bellId,
              speakerIds: [],
              source: 'schedule',
            });
            try {
              store.commit({ reason: 'tick' });
            } catch {
              /* 忽略 */
            }
          }
        }

        // 可选：小米云端语音播报（不适合 DLNA 的音箱用）
        // 正式铃是派生条目，只响铃不播报，避免同一个时间点被念两遍
        if (ttsEnabled && item.source !== 'formal') {
          if (dryRun) {
            addLog(store, {
              type: 'play',
              level: 'info',
              result: 'skip',
              title: `语音播报 · ${item.name}`,
              detail: '模拟模式，未发送云端语音播报',
              scheduleId: item.scheduleId || '',
              bellId: item.bellId,
              speakerIds: [],
              source: 'schedule',
            });
          } else {
            try {
              const text = buildAnnounceText(ttsSettings, item.name);
              // 日程未单独设置音量时，跟随「全局默认音量」，让顶栏音量调节对语音播报同样生效
              const announceVolume = item.volume !== null && item.volume !== undefined
                ? item.volume
                : (Number.isFinite(Number(settings.defaultVolume)) ? Number(settings.defaultVolume) : 60);
              const result = await xiaomiTts.announce(text, { dids: ttsSettings.dids, volume: announceVolume, channel: ttsSettings.channel });
              const nameList = (result.results || []).map((r) => `${r.name}${r.ok ? '✓' : '✗'}`).join('、');
              addLog(store, {
                type: 'play',
                level: result.ok ? 'info' : 'warn',
                result: result.ok ? 'ok' : 'fail',
                title: `语音播报 · ${item.name}`,
                detail: `${result.detail}${nameList ? `（${nameList}）` : ''}${late ? '（补播）' : ''}`,
                scheduleId: item.scheduleId || '',
                bellId: item.bellId,
                speakerIds: [],
                source: 'schedule',
              });
            } catch (error) {
              addLog(store, {
                type: 'play',
                level: 'warn',
                result: 'fail',
                title: `语音播报 · ${item.name}`,
                detail: String(error?.message || error).slice(0, 300),
                scheduleId: item.scheduleId || '',
                bellId: item.bellId,
                speakerIds: [],
                source: 'schedule',
              });
            }
            try {
              store.commit({ reason: 'tick' });
            } catch {
              /* 忽略 */
            }
          }
        }
      }
      try {
        store.commit({ reason: 'tick' });
      } catch {
        /* 忽略 */
      }
      return playable.map(({ item }) => item.key);
    } catch (error) {
      // tick 内任何异常都不允许拖垮进程
      console.error('[TimeMane] 调度 tick 异常：', error);
      return null;
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    stopped = false;
    // 启动立即先跑一次
    runTick(new Date()).catch(() => {});
    timer = setInterval(() => {
      runTick(new Date()).catch(() => {});
    }, Math.max(200, Number(tickMs) || DEFAULT_TICK_MS));
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    tick: runTick,
    start,
    stop,
    get busy() {
      return busy;
    },
  };
}

/** 模块级默认调度器（供导出的 tick()/startScheduler() 使用） */
let globalScheduler = null;

/**
 * 启动调度循环（契约签名；createApi 内部使用同款实现）
 * @param {{store:object, player:object, presence?:object, xiaomiTts?:object|null, onChange?:Function, tickMs?:number}} options
 */
export function startScheduler({ store, player, presence = null, xiaomiTts = null, onChange = null, tickMs = DEFAULT_TICK_MS } = {}) {
  stopScheduler();
  globalScheduler = createScheduler({ store, player, xiaomiTts, onChange, tickMs });
  globalScheduler.start();
  return globalScheduler;
}

/** 停止模块级默认调度器 */
export function stopScheduler() {
  if (globalScheduler) {
    globalScheduler.stop();
    globalScheduler = null;
  }
}

/** 手动推进一次调度（测试用；需先 startScheduler） */
export async function tick(now = new Date()) {
  if (!globalScheduler) return null;
  return globalScheduler.tick(now);
}

/* ------------------------------------------------------------------ */
/* API 主体                                                            */
/* ------------------------------------------------------------------ */

/**
 * 创建 API 处理器
 * @param {{
 *   store: object, sse?: object, presence?: object, auth?: object, player?: object,
 *   serverInfo?: object, tickMs?: number, version?: string, dataDir?: string|null,
 *   talk?: object|null, tunnel?: object|null,
 * }} options
 */
export function createApi({
  store,
  sse = null,
  presence = null,
  auth = null,
  player = null,
  serverInfo = {},
  tickMs = DEFAULT_TICK_MS,
  dataDir = null,
  talk = null,
  tunnel = null,
} = {}) {
  if (!store) throw new Error('createApi 需要 store');
  const startedAtMs = Number(serverInfo.startedAtMs) || Date.now();
  const xiaomiTts = dataDir ? createXiaomiTts({ dataDir }) : null;
  const ai = dataDir ? createAiService({ store, dataDir }) : null;
  const runtimeCtx = { serverInfo, presence, tickMs };

  let scheduler = null;

  function snapshot() {
    return { state: toClientState(store.state), runtime: buildRuntime(store.state, { ...runtimeCtx, now: new Date() }) };
  }

  function broadcastState(reason = 'mutation') {
    if (!sse || typeof sse.broadcast !== 'function') return;
    try {
      sse.broadcast('state', { ...snapshot(), reason });
    } catch (error) {
      console.error('[TimeMane] SSE 广播失败', error);
    }
  }

  // 所有 store 写操作（含 player 写入的 playing 状态）都通过订阅转发为 SSE state
  store.subscribe((state, meta = {}) => {
    broadcastState(meta.reason || 'mutation');
  });

  function logEntry(entry) {
    try {
      return addLog(store, entry);
    } catch {
      return null;
    }
  }

  function snapshotWith(extra = {}) {
    return { ...snapshot(), ...extra };
  }

  /* ---------------- 路由表（按 segments 匹配） ---------------- */

  const routes = [
    { method: 'GET', parts: ['health'], open: true, handler: hHealth },
    { method: 'GET', parts: ['auth'], open: true, handler: hAuthInfo },
    { method: 'POST', parts: ['login'], open: true, handler: hLogin },
    { method: 'GET', parts: ['state'], handler: hState },
    { method: 'GET', parts: ['events'], handler: hEvents },
    { method: 'POST', parts: ['presence'], handler: hPresence },
    { method: 'POST', parts: ['presence', 'leave'], handler: hPresenceLeave },
    { method: 'PATCH', parts: ['settings'], handler: hPatchSettings },
    { method: 'POST', parts: ['settings', 'pin'], handler: hSetPin },
    { method: 'GET', parts: ['xiaomi', 'status'], handler: hXiaomiStatus },
    { method: 'POST', parts: ['xiaomi', 'test'], handler: hXiaomiTest },
    { method: 'GET', parts: ['talk', 'status'], handler: hTalkStatus },
    { method: 'GET', parts: ['tunnel'], handler: hTunnelStatus },
    { method: 'PATCH', parts: ['tunnel', 'settings'], handler: hTunnelSettings },
    { method: 'POST', parts: ['tunnel', 'start'], handler: hTunnelStart },
    { method: 'POST', parts: ['tunnel', 'stop'], handler: hTunnelStop },
    { method: 'POST', parts: ['tunnel', 'install'], handler: hTunnelInstall },
    { method: 'POST', parts: ['schedules'], handler: hCreateSchedule },
    { method: 'POST', parts: ['schedules', 'bulk'], handler: hBulkSchedules },
    { method: 'POST', parts: ['schedules', 'template'], handler: hTemplateSchedules },
    { method: 'POST', parts: ['timetable', 'preview'], handler: hTimetablePreview },
    { method: 'POST', parts: ['timetable', 'apply'], handler: hTimetableApply },
    { method: 'GET', parts: ['audit'], handler: hAudit },
    { method: 'GET', parts: ['ai', 'status'], handler: hAiStatus },
    { method: 'PATCH', parts: ['ai', 'settings'], handler: hAiSettings },
    { method: 'POST', parts: ['ai', 'test'], handler: hAiTest },
    { method: 'POST', parts: ['ai', 'parse'], handler: hAiParse },
    { method: 'POST', parts: ['ai', 'apply'], handler: hAiApply },
    { method: 'POST', parts: ['ai', 'undo'], handler: hAiUndo },
    { method: 'PATCH', parts: ['schedules', ':id'], handler: hUpdateSchedule },
    { method: 'DELETE', parts: ['schedules', ':id'], handler: hDeleteSchedule },
    { method: 'POST', parts: ['bells', 'upload'], handler: hUploadBell },
    { method: 'PATCH', parts: ['bells', ':id'], handler: hRenameBell },
    { method: 'DELETE', parts: ['bells', ':id'], handler: hDeleteBell },
    { method: 'POST', parts: ['speakers', 'discover'], handler: hDiscoverSpeakers },
    { method: 'POST', parts: ['speakers', 'probe'], handler: hProbeSpeaker },
    { method: 'POST', parts: ['speakers'], handler: hAddSpeaker },
    { method: 'PATCH', parts: ['speakers', ':id'], handler: hUpdateSpeaker },
    { method: 'DELETE', parts: ['speakers', ':id'], handler: hDeleteSpeaker },
    { method: 'POST', parts: ['speakers', ':id', 'check'], handler: hCheckSpeaker },
    { method: 'POST', parts: ['speakers', ':id', 'volume'], handler: hSpeakerVolume },
    { method: 'POST', parts: ['speakers', ':id', 'test'], handler: hTestSpeaker },
    { method: 'POST', parts: ['play'], handler: hPlay },
    { method: 'POST', parts: ['stop'], handler: hStop },
    { method: 'POST', parts: ['volume'], handler: hVolume },
    { method: 'PUT', parts: ['calendar'], handler: hPutCalendar },
    { method: 'GET', parts: ['logs'], handler: hGetLogs },
    { method: 'DELETE', parts: ['logs'], handler: hClearLogs },
    { method: 'GET', parts: ['backup'], handler: hExportBackup },
    { method: 'POST', parts: ['backup'], handler: hImportBackup },
  ];

  function matchRoute(method, parts) {
    for (const route of routes) {
      if (route.method !== method) continue;
      if (route.parts.length !== parts.length) continue;
      const params = {};
      let matched = true;
      for (let i = 0; i < route.parts.length; i += 1) {
        const pattern = route.parts[i];
        if (pattern.startsWith(':')) {
          try {
            params[pattern.slice(1)] = decodeURIComponent(parts[i]);
          } catch {
            matched = false;
            break;
          }
        } else if (pattern !== parts[i]) {
          matched = false;
          break;
        }
      }
      if (matched) return { route, params };
    }
    return null;
  }

  /* ---------------- 各端点实现 ---------------- */

  /* ---------------- 远程访问（cloudflared 隧道） ---------------- */

  function requireTunnel() {
    if (!tunnel || typeof tunnel.status !== 'function') {
      throw new ApiError(503, 'TUNNEL_DISABLED', '远程访问未启用');
    }
    return tunnel;
  }

  function throwTunnelFailure(result) {
    throw new ApiError(
      Number(result?.httpStatus) || 400,
      result?.code || 'TUNNEL_ERROR',
      result?.message || '远程访问操作失败',
    );
  }

  function hTunnelStatus(req, res) {
    sendJson(res, 200, requireTunnel().status());
  }

  async function hTunnelSettings(req, res) {
    const manager = requireTunnel();
    const body = await readJson(req);
    const result = manager.updateConfig(body);
    if (!result.ok) throwTunnelFailure(result);
    sendJson(res, 200, { ok: true, ...result.status });
  }

  async function hTunnelStart(req, res) {
    const manager = requireTunnel();
    const result = manager.start();
    if (!result.ok) throwTunnelFailure(result);
    const status = result.status || manager.status();
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: '开启远程访问',
      detail: `已启动 cloudflared 隧道（${status.mode === 'named' ? '固定域名' : '快速隧道'}）`,
      source: 'system',
    });
    try {
      store.commit({ reason: 'mutation' });
    } catch {
      /* 忽略 */
    }
    sendJson(res, 200, { ok: true, status });
  }

  async function hTunnelStop(req, res) {
    const manager = requireTunnel();
    const result = await manager.stop();
    if (!result.ok) throwTunnelFailure(result);
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: '关闭远程访问',
      detail: 'cloudflared 隧道已停止',
      source: 'system',
    });
    try {
      store.commit({ reason: 'mutation' });
    } catch {
      /* 忽略 */
    }
    sendJson(res, 200, { ok: true, status: result.status || manager.status() });
  }

  async function hTunnelInstall(req, res) {
    const manager = requireTunnel();
    if (typeof manager.ensureBinary !== 'function') {
      throw new ApiError(503, 'TUNNEL_DISABLED', '远程访问未启用');
    }
    const result = await manager.ensureBinary();
    if (!result.ok) throwTunnelFailure(result);
    const mb = Math.round((Number(result.bytes) || 0) / 1024 / 1024);
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: '安装 cloudflared',
      detail: `已下载 cloudflared${mb ? `（${mb}MB）` : ''}`,
      source: 'system',
    });
    try {
      store.commit({ reason: 'mutation' });
    } catch {
      /* 忽略 */
    }
    sendJson(res, 200, { ok: true, path: result.path, bytes: result.bytes });
  }

  function hTalkStatus(req, res) {
    const status = talk && typeof talk.status === 'function'
      ? talk.status()
      : { talker: null, listeners: 0, updatedAt: new Date().toISOString() };
    sendJson(res, 200, {
      ...status,
      httpsPort: Number(serverInfo.httpsPort) || 0,
      httpsReady: serverInfo.httpsReady === true,
      lanIp: serverInfo.lanIp || '',
      mdnsHost: serverInfo.mdnsHost || '',
    });
  }

  function hHealth(req, res) {
    sendJson(res, 200, {
      ok: true,
      name: 'timemane',
      version: serverInfo.version || '1.0.0',
      uptimeMs: Math.max(0, Date.now() - startedAtMs),
      time: new Date().toISOString(),
      // 手机摄像头/麦克风需要 HTTPS：给独立页面（camera.html）拼地址用
      httpsReady: serverInfo.httpsReady === true,
      httpsPort: Number(serverInfo.httpsPort) || 0,
    });
  }

  function hAuthInfo(req, res) {
    sendJson(res, 200, { pinEnabled: Boolean(store.state.settings.pinHash) });
  }

  async function hLogin(req, res) {
    const body = await readJson(req);
    const pin = typeof body.pin === 'string' ? body.pin.trim() : String(body.pin ?? '').trim();
    const clientIp = normalizeIp(req.socket?.remoteAddress || req.connection?.remoteAddress || '');
    const result = auth.login(pin, clientIp);
    if (!result.ok) {
      const status = result.code === 'RATE_LIMITED' ? 429 : result.code === 'PIN_DISABLED' ? 400 : 401;
      sendError(res, status, result.code || 'BAD_PIN', result.message || 'PIN 错误');
      return;
    }
    logEntry({ type: 'login', level: 'info', result: 'ok', title: '登录成功', detail: '中控台已通过 PIN 验证', source: 'system' });
    try {
      store.commit({ reason: 'mutation' });
    } catch {
      /* 忽略 */
    }
    sendJson(res, 200, { token: result.token, pinEnabled: true });
  }

  function hState(req, res) {
    sendJson(res, 200, snapshot());
  }

  function hEvents(req, res, url) {
    if (!sse) {
      sendError(res, 503, 'SSE_DISABLED', '实时推送未启用');
      return;
    }
    const clientId = String(url.searchParams.get('clientId') || '').trim().slice(0, 64)
      || `c-${crypto.randomBytes(4).toString('hex')}`;
    sse.handle(req, res, {
      clientId,
      hello: {
        clientId,
        version: serverInfo.version || '1.0.0',
        serverNow: new Date().toISOString(),
      },
    });
  }

  async function hPresence(req, res) {
    const body = await readJson(req);
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 64) : '';
    if (!clientId) throw badRequest('INVALID_CLIENT_ID', '缺少 clientId');
    const clients = presence.touch({
      clientId,
      platform: typeof body.platform === 'string' ? body.platform : 'other',
      name: typeof body.name === 'string' ? body.name : '',
      ip: normalizeIp(req.socket?.remoteAddress || req.connection?.remoteAddress || ''),
      userAgent: String(req.headers['user-agent'] || ''),
    });
    sendJson(res, 200, { ok: true, clients });
  }

  async function hPresenceLeave(req, res) {
    const body = await readJson(req);
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 64) : '';
    presence.remove(clientId);
    sendJson(res, 200, { ok: true });
  }

  async function hPatchSettings(req, res) {
    const body = await readJson(req);
    const patch = {};
    for (const key of SETTINGS_WRITABLE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'defaultVolume')) {
      const volume = Number(patch.defaultVolume);
      if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
        throw badRequest('INVALID_VOLUME', '音量必须为 0-100 的数字');
      }
      patch.defaultVolume = Math.round(volume);
    }
    for (const key of ['muteAll', 'dryRun', 'localFallback', 'autoDiscover', 'preferMp3']) {
      if (Object.prototype.hasOwnProperty.call(patch, key) && typeof patch[key] !== 'boolean') {
        throw badRequest('INVALID_FIELD', `${key} 必须为布尔值`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'xiaomiTts')) {
      const current = store.state.settings.xiaomiTts || {};
      const raw = patch.xiaomiTts;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw badRequest('INVALID_FIELD', 'xiaomiTts 必须为对象');
      }
      const next = {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : current.enabled === true,
        dids: Array.isArray(raw.dids)
          ? [...new Set(raw.dids.filter((id) => typeof id === 'string').map((id) => id.trim().slice(0, 80)).filter(Boolean))]
          : Array.isArray(current.dids) ? [...current.dids] : [],
        prefix: typeof raw.prefix === 'string' ? raw.prefix.slice(0, 20) : current.prefix || '',
        suffix: typeof raw.suffix === 'string' ? raw.suffix.slice(0, 20) : current.suffix || '',
        channel: raw.channel === 'miot' ? 'miot' : raw.channel === 'mina' ? 'mina' : (current.channel === 'miot' ? 'miot' : 'mina'),
      };
      if (next.enabled && !(xiaomiTts && xiaomiTts.reload() && xiaomiTts.status().configured)) {
        throw badRequest('XIAOMI_NOT_CONFIGURED', '尚未导入小米账号：请先在服务器上运行 node tools/xiaomi-auth.js', 400);
      }
      patch.xiaomiTts = next;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'formalBell')) {
      const current = store.state.settings.formalBell || {};
      const raw = patch.formalBell;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw badRequest('INVALID_FIELD', 'formalBell 必须为对象');
      }
      const next = normalizeFormalBell({ ...current, ...raw });
      if (!(store.state.bells || []).some((b) => b.id === next.bellId)) {
        throw badRequest('INVALID_BELL', '正式铃引用的铃声不存在');
      }
      patch.formalBell = next;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'ai')) {
      const current = store.state.settings.ai || {};
      const raw = patch.ai;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw badRequest('INVALID_FIELD', 'ai 必须为对象');
      }
      patch.ai = normalizeAiSettings({ ...current, ...raw });
    }
    store.update((state) => {
      Object.assign(state.settings, patch);
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshot());
  }

  async function hSetPin(req, res) {
    const body = await readJson(req);
    const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
    const currentPin = typeof body.currentPin === 'string' ? body.currentPin.trim() : '';
    const state = store.state;
    const hasPin = Boolean(state.settings.pinHash);
    if (hasPin && currentPin && hashPin(currentPin) !== state.settings.pinHash) {
      throw badRequest('WRONG_PIN', '当前 PIN 不正确', 403);
    }
    if (pin && !/^\d{4,8}$/.test(pin)) {
      throw badRequest('BAD_PIN_FORMAT', 'PIN 必须为 4-8 位数字');
    }
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: pin ? '设置 PIN 保护' : '取消 PIN 保护',
      detail: pin ? '此后写操作需要 PIN 登录' : '中控台恢复为开放模式',
      source: 'system',
    });
    store.update((draft) => {
      draft.settings.pinHash = pin ? hashPin(pin) : '';
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshot());
  }

  /* ---- 小爱云端语音播报 ---- */

  function xiaomiStatusSnapshot() {
    if (xiaomiTts) {
      try {
        xiaomiTts.reload();
      } catch {
        /* 配置损坏时保持未配置状态 */
      }
    }
    const status = xiaomiTts
      ? xiaomiTts.status()
      : { configured: false, attached: false, devices: [], importedAt: '', lastAt: '', lastError: '', lastResults: [] };
    return { ...status, settings: store.state.settings.xiaomiTts || {} };
  }

  function hXiaomiStatus(req, res) {
    sendJson(res, 200, xiaomiStatusSnapshot());
  }

  async function hXiaomiTest(req, res) {
    const body = await readJson(req);
    const text = typeof body.text === 'string' && body.text.trim()
      ? body.text.trim().slice(0, 120)
      : '语音播报测试';
    if (!xiaomiTts || !xiaomiTts.reload() || !xiaomiTts.status().configured) {
      throw badRequest('XIAOMI_NOT_CONFIGURED', '尚未导入小米账号：请先在服务器上运行 node tools/xiaomi-auth.js', 400);
    }
    const ttsSettings = store.state.settings.xiaomiTts || {};
    // 可选：只对指定音箱试播（设置页「逐台试播」用，方便排查哪一台不响）
    const picked = Array.isArray(body.dids)
      ? body.dids.filter((id) => typeof id === 'string' && id).slice(0, 10)
      : null;
    const result = await xiaomiTts.announce(text, { dids: picked || ttsSettings.dids });
    logEntry({
      type: 'play',
      level: result.ok ? 'info' : 'warn',
      result: result.ok ? 'ok' : 'fail',
      title: '语音播报测试',
      detail: result.detail,
      source: 'manual',
    });
    store.commit({ reason: 'mutation' });
    sendJson(res, 200, result);
  }

  /* ---- 作息表 ---- */

  function validateBell(body) {
    if (Object.prototype.hasOwnProperty.call(body, 'bellId')) {
      const bellId = typeof body.bellId === 'string' ? body.bellId : '';
      if (!(store.state.bells || []).some((bell) => bell.id === bellId)) {
        throw badRequest('BELL_NOT_FOUND', '所选铃声不存在');
      }
    }
  }

  function validateTimeField(value) {
    const time = normalizeTime(value);
    if (!time) throw badRequest('INVALID_TIME', '时间格式应为 HH:MM（例如 08:00）');
    return time;
  }

  async function hCreateSchedule(req, res) {
    const body = await readJson(req);
    const time = validateTimeField(body.time);
    validateBell(body);
    const id = newId('sched');
    store.update((state) => {
      state.schedules.push({
        id,
        name: body.name,
        time,
        days: body.days,
        bellId: body.bellId,
        type: body.type,
        enabled: body.enabled,
        targets: body.targets,
        volume: body.volume,
        remark: body.remark,
        formal: body.formal,
      });
    }, { reason: 'mutation' });
    const created = (store.state.schedules || []).find((item) => item.id === id);
    sendJson(res, 201, snapshotWith({ schedule: created || null }));
  }

  const SCHEDULE_EDITABLE_KEYS = ['name', 'days', 'bellId', 'type', 'enabled', 'targets', 'volume', 'remark', 'formal'];

  async function hUpdateSchedule(req, res, url, params) {
    const body = await readJson(req);
    const id = params.id;
    if (!(store.state.schedules || []).some((item) => item.id === id)) {
      throw badRequest('NOT_FOUND', '日程不存在', 404);
    }
    let time = null;
    if (Object.prototype.hasOwnProperty.call(body, 'time')) time = validateTimeField(body.time);
    validateBell(body);
    store.update((state) => {
      const target = (state.schedules || []).find((item) => item.id === id);
      if (!target) return;
      for (const key of SCHEDULE_EDITABLE_KEYS) {
        if (Object.prototype.hasOwnProperty.call(body, key)) target[key] = body[key];
      }
      if (time) target.time = time;
    }, { reason: 'mutation' });
    const updated = (store.state.schedules || []).find((item) => item.id === id) || null;
    sendJson(res, 200, snapshotWith({ schedule: updated }));
  }

  async function hDeleteSchedule(req, res, url, params) {
    const id = params.id;
    if (!(store.state.schedules || []).some((item) => item.id === id)) {
      throw badRequest('NOT_FOUND', '日程不存在', 404);
    }
    store.update((state) => {
      state.schedules = (state.schedules || []).filter((item) => item.id !== id);
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshot());
  }

  async function hBulkSchedules(req, res) {
    const body = await readJson(req);
    const action = String(body.action || '');
    if (!['enable', 'disable', 'delete', 'shift', 'bell', 'volume'].includes(action)) {
      throw badRequest('INVALID_ACTION', '未知的批量操作（enable/disable/delete/shift/bell/volume）');
    }
    const ids = Array.isArray(body.ids)
      ? [...new Set(body.ids.filter((id) => typeof id === 'string' && id))]
      : null;
    if (action === 'bell') {
      validateBell(body);
      const bellId = body.bellId;
      let affected = 0;
      store.update((state) => {
        for (const schedule of state.schedules || []) {
          if (ids && !ids.includes(schedule.id)) continue;
          schedule.bellId = bellId;
          affected += 1;
        }
      }, { reason: 'mutation' });
      sendJson(res, 200, snapshotWith({ affected, dropped: 0 }));
      return;
    }
    if (action === 'volume') {
      // volume = null 表示恢复「跟随全局默认音量」
      let volume = null;
      if (body.volume !== null && body.volume !== undefined) {
        const parsed = Number(body.volume);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          throw badRequest('INVALID_VOLUME', '音量必须为 0–100 的数字，或 null 表示跟随全局音量');
        }
        volume = Math.round(parsed);
      }
      let affected = 0;
      store.update((state) => {
        for (const schedule of state.schedules || []) {
          if (ids && !ids.includes(schedule.id)) continue;
          schedule.volume = volume;
          affected += 1;
        }
      }, { reason: 'mutation' });
      sendJson(res, 200, snapshotWith({ affected, dropped: 0 }));
      return;
    }
    if (action === 'shift') {
      const minutes = Number(body.minutes);
      if (!Number.isFinite(minutes) || Math.round(minutes) === 0) {
        throw badRequest('INVALID_MINUTES', '平移分钟数必须为非 0 数字');
      }
      const delta = Math.round(minutes);
      let affected = 0;
      let dropped = 0;
      store.update((state) => {
        for (const schedule of state.schedules || []) {
          if (ids && !ids.includes(schedule.id)) continue;
          const next = shiftTime(schedule.time, delta);
          if (!next) {
            dropped += 1;
            continue;
          }
          schedule.time = next;
          affected += 1;
        }
      }, { reason: 'mutation' });
      sendJson(res, 200, snapshotWith({ affected, dropped }));
      return;
    }
    let affected = 0;
    store.update((state) => {
      if (action === 'delete') {
        const before = (state.schedules || []).length;
        state.schedules = (state.schedules || []).filter((item) => (ids ? !ids.includes(item.id) : false));
        affected = before - state.schedules.length;
        return;
      }
      const enabled = action === 'enable';
      for (const schedule of state.schedules || []) {
        if (ids && !ids.includes(schedule.id)) continue;
        schedule.enabled = enabled;
        affected += 1;
      }
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshotWith({ affected, dropped: 0 }));
  }

  async function hTemplateSchedules(req, res) {
    const body = await readJson(req);
    const key = String(body.template || '');
    if (!SCHEDULE_TEMPLATES[key]) {
      throw badRequest('INVALID_TEMPLATE', '未知的模板类型（primary/middle/high）');
    }
    const rows = buildTemplateSchedules(key, store.state.bells);
    const replace = body.replace === true;
    store.update((state) => {
      if (replace) state.schedules = rows;
      else state.schedules = [...(state.schedules || []), ...rows];
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshotWith({ created: rows.length, template: key }));
  }

  /* ---- 课表：按节次生成整份作息 / 校验 ---- */

  function timetableConfigOf(body) {
    if (body && typeof body === 'object' && body.config !== undefined) return body.config;
    return body;
  }

  async function hTimetablePreview(req, res) {
    const body = await readJson(req);
    const result = generateTimetableRows(timetableConfigOf(body));
    sendJson(res, 200, {
      config: result.config,
      rows: result.rows,
      warnings: result.warnings,
      summary: result.summary,
      existing: (store.state.schedules || []).length,
      lastAppliedAt: store.state.settings?.timetable?.appliedAt || '',
    });
  }

  async function hTimetableApply(req, res) {
    const body = await readJson(req);
    const mode = body && body.mode === 'append' ? 'append' : 'replace';
    const result = generateTimetableRows(timetableConfigOf(body));
    if (!result.rows.length) throw badRequest('EMPTY_TIMETABLE', '生成的作息为空，请检查参数');
    const days = Array.isArray(result.config.days) && result.config.days.length ? result.config.days : [1, 2, 3, 4, 5];
    const bellIds = new Set((store.state.bells || []).map((b) => b.id));
    const builtinBellId = (store.state.bells || []).find((b) => b.kind === 'builtin')?.id || '';
    let created = 0;
    let removed = 0;
    store.update((state) => {
      if (mode === 'replace') {
        removed = (state.schedules || []).length;
        state.schedules = [];
      }
      for (const row of result.rows) {
        let bellId = TYPE_DEFAULT_BELL[row.type] || 'builtin-notice';
        if (!bellIds.has(bellId)) bellId = builtinBellId;
        state.schedules.push({
          id: newId('sched'),
          name: row.name,
          time: row.time,
          days: [...days],
          bellId,
          type: row.type,
          enabled: true,
          targets: ['all'],
          volume: null,
          remark: '节次生成',
        });
        created += 1;
      }
      state.settings.timetable = {
        config: result.config,
        appliedAt: new Date().toISOString(),
      };
    }, { reason: 'mutation' });
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: '按节次生成作息',
      detail: `生成 ${created} 条${mode === 'replace' ? `，替换原有 ${removed} 条` : ''}${result.warnings.length ? `；提示 ${result.warnings.length} 条` : ''}`,
      source: 'system',
    });
    sendJson(res, 200, snapshotWith({ created, removed, warnings: result.warnings, config: result.config }));
  }

  function hAudit(req, res) {
    sendJson(res, 200, auditSchedules(store.state));
  }

  /* ---- AI 调整课表 ---- */

  function requireAi() {
    if (!ai) throw badRequest('AI_UNAVAILABLE', '当前运行模式未启用 AI 服务（缺少数据目录）', 503);
    return ai;
  }

  function hAiStatus(req, res) {
    sendJson(res, 200, requireAi().status());
  }

  async function hAiSettings(req, res) {
    const body = await readJson(req);
    const patch = {};
    for (const key of ['enabled', 'baseUrl', 'model', 'apiKey']) {
      if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
    }
    let status;
    try {
      status = requireAi().updateSettings(patch);
    } catch (error) {
      throw badRequest('INVALID_AI_SETTINGS', String(error?.message || error).slice(0, 200));
    }
    sendJson(res, 200, snapshotWith({ ai: status }));
  }

  async function hAiTest(req, res) {
    const body = await readJson(req).catch(() => ({}));
    const overrides = {};
    for (const key of ['baseUrl', 'model', 'apiKey']) {
      if (typeof body?.[key] === 'string') overrides[key] = body[key];
    }
    sendJson(res, 200, await requireAi().test(overrides));
  }

  async function hAiParse(req, res) {
    const body = await readJson(req);
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    if (!instruction || instruction.length > 500) {
      throw badRequest('INVALID_INSTRUCTION', '指令不能为空，且不超过 500 个字符');
    }
    sendJson(res, 200, await requireAi().parse(instruction));
  }

  async function hAiApply(req, res) {
    const body = await readJson(req);
    if (!Array.isArray(body.operations) || body.operations.length === 0) {
      throw badRequest('INVALID_OPERATIONS', 'operations 必须是非空数组');
    }
    let result;
    try {
      result = await requireAi().apply(body.operations);
    } catch (error) {
      throw badRequest('AI_APPLY_FAILED', String(error?.message || error).slice(0, 200));
    }
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: 'AI 调整课表',
      detail: `${result.summary || '已应用调整'}（${Number(result.changed) || 0} 条变更）`,
      source: 'ai',
    });
    sendJson(res, 200, { ...snapshot(), ...result });
  }

  async function hAiUndo(req, res) {
    const result = await requireAi().undo();
    if (result && result.ok) {
      logEntry({
        type: 'system',
        level: 'info',
        result: 'ok',
        title: '撤销 AI 调整',
        detail: '已恢复上一次 AI 调整前的作息表',
        source: 'ai',
      });
    }
    sendJson(res, 200, { ...snapshot(), ...result });
  }

  /* ---- 铃声 ---- */

  async function hUploadBell(req, res, url) {
    const rawName = url.searchParams.get('name') || 'upload.mp3';
    const safeBase = path.basename(String(rawName).replace(/\\/g, '/')).slice(0, 100) || 'upload.mp3';
    const ext = path.extname(safeBase).toLowerCase();
    if (!ALLOWED_UPLOAD_EXT.has(ext)) {
      throw badRequest('UNSUPPORTED_FORMAT', '仅支持 mp3 / wav / m4a / ogg / flac 格式的音频文件', 415);
    }
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
      throw badRequest('UNSUPPORTED_MEDIA_TYPE', `不支持的 Content-Type：${contentType}`, 415);
    }
    const declaredLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      throw badRequest('PAYLOAD_TOO_LARGE', '音频文件不能超过 20MB', 413);
    }
    const buffer = await readBody(req, { limit: MAX_UPLOAD_BYTES });
    if (!buffer.length) throw badRequest('EMPTY_FILE', '上传内容为空');

    fs.mkdirSync(store.uploadDir, { recursive: true });
    let bellId = newId('bell');
    let fileName = `upload-${bellId.slice(5)}${ext}`;
    let filePath = path.join(store.uploadDir, fileName);
    for (let attempts = 0; attempts < 5 && fs.existsSync(filePath); attempts += 1) {
      bellId = newId('bell');
      fileName = `upload-${bellId.slice(5)}${ext}`;
      filePath = path.join(store.uploadDir, fileName);
    }
    if (fs.existsSync(filePath)) throw badRequest('FILE_CONFLICT', '同名文件已存在，请重试', 409);
    try {
      fs.writeFileSync(filePath, buffer, { flag: 'wx' });
    } catch (error) {
      if (error && error.code === 'EEXIST') throw badRequest('FILE_CONFLICT', '同名文件已存在，请重试', 409);
      throw new ApiError(500, 'WRITE_FAILED', `保存音频文件失败：${error?.message || error}`);
    }

    let durationMs = ext === '.wav' ? wavDurationMs(buffer) : null;
    if (!durationMs) durationMs = await ffprobeDurationMs(filePath);
    durationMs = Math.max(200, Math.min(3_600_000, Math.round(Number(durationMs) || 3000)));

    const displayName = path.basename(safeBase, ext).trim().slice(0, 40) || '自定义铃声';
    const speakerBell = {
      id: bellId,
      name: displayName,
      kind: 'upload',
      desc: '上传的音频',
      durationMs,
      file: fileName,
      mime: UPLOAD_EXT_MIME[ext],
      sizeBytes: buffer.length,
      uploadedAt: new Date().toISOString(),
    };
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: '上传铃声',
      detail: `${displayName}（${(buffer.length / 1024).toFixed(0)} KB · ${(durationMs / 1000).toFixed(1)} 秒）`,
      bellId,
      source: 'system',
    });
    store.update((state) => {
      state.bells.push(speakerBell);
    }, { reason: 'mutation' });
    const created = (store.state.bells || []).find((bell) => bell.id === bellId) || speakerBell;
    sendJson(res, 201, snapshotWith({ bell: created }));
  }

  async function hRenameBell(req, res, url, params) {
    const body = await readJson(req);
    const id = params.id;
    const bell = (store.state.bells || []).find((item) => item.id === id);
    if (!bell) throw badRequest('NOT_FOUND', '铃声不存在', 404);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
    if (!name) throw badRequest('INVALID_NAME', '铃声名称不能为空');
    store.update((state) => {
      const target = (state.bells || []).find((item) => item.id === id);
      if (target) target.name = name;
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshot());
  }

  async function hDeleteBell(req, res, url, params) {
    const id = params.id;
    const bell = (store.state.bells || []).find((item) => item.id === id);
    if (!bell) throw badRequest('NOT_FOUND', '铃声不存在', 404);
    if (bell.kind === 'builtin') throw badRequest('BUILTIN_READ_ONLY', '内置铃声不可删除（可以重命名）');
    const usedBySchedules = (store.state.schedules || []).filter((item) => item.bellId === id).map((item) => item.name);
    const usedByOverrides = (store.state.calendar?.overrides || [])
      .filter((override) => (override.extra || []).some((extra) => extra.bellId === id))
      .map((override) => override.name || override.date);
    const usedBy = [...usedBySchedules, ...usedByOverrides];
    if (usedBy.length) {
      throw badRequest(
        'BELL_IN_USE',
        `铃声正被 ${usedBy.slice(0, 3).join('、')}${usedBy.length > 3 ? ' 等' : ''} 使用，无法删除`,
        409,
      );
    }
    const filePath = bell.file ? path.join(store.uploadDir, bell.file) : '';
    store.update((state) => {
      state.bells = (state.bells || []).filter((item) => item.id !== id);
    }, { reason: 'mutation' });
    if (filePath) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        /* 文件可能已不存在 */
      }
    }
    sendJson(res, 200, snapshot());
  }

  /* ---- 音箱 ---- */

  async function hDiscoverSpeakers(req, res) {
    const body = await readJson(req);
    const requested = Number(body.timeoutMs);
    const timeoutMs = Number.isFinite(requested) ? Math.max(500, Math.min(10000, Math.round(requested))) : 2000;
    const started = Date.now();
    const found = await player.discover({ timeoutMs });
    const tookMs = Date.now() - started;
    logEntry({
      type: 'discover',
      level: found.length ? 'info' : 'warn',
      result: found.length ? 'ok' : 'warn',
      title: '发现音箱',
      detail: found.length ? `发现 ${found.length} 台 DLNA 渲染器` : '未发现 DLNA 音箱（请检查同一局域网与 DLNA 开关）',
      source: 'system',
    });
    try {
      store.commit({ reason: 'mutation' });
    } catch {
      /* 忽略 */
    }
    sendJson(res, 200, { found, tookMs });
  }

  async function hProbeSpeaker(req, res) {
    const body = await readJson(req);
    const host = typeof body.host === 'string' ? body.host.trim() : '';
    if (!host) throw badRequest('INVALID_HOST', '请填写需要探测的 IP 地址');
    const found = await player.probe(host, body.port);
    sendJson(res, 200, { found: found || null });
  }

  async function hAddSpeaker(req, res) {
    const body = await readJson(req);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
    if (!name) throw badRequest('INVALID_NAME', '请填写音箱名称');
    const protocol = body.protocol === 'local' ? 'local' : 'dlna';
    let host = typeof body.host === 'string' ? body.host.trim().slice(0, 80) : '';
    if (!host) {
      if (protocol === 'local') host = '127.0.0.1';
      else throw badRequest('INVALID_HOST', '请填写音箱 IP 地址');
    }
    host = host.replace(/^https?:\/\//i, '').split('/')[0].slice(0, 80);
    const wantedPort = Number(body.port);
    const port = protocol === 'local'
      ? 0
      : Number.isFinite(wantedPort) && wantedPort > 0 && wantedPort < 65536
        ? Math.round(wantedPort)
        : 9999;

    const providedId = typeof body.id === 'string' ? body.id.trim().slice(0, 80) : '';
    const id = providedId || player.speakerIdFor(body.udn, host, port);
    if ((store.state.speakers || []).some((speaker) => speaker.id === id)) {
      throw badRequest('SPEAKER_EXISTS', `音箱 ${name} 已存在（id: ${id}）`, 409);
    }
    const speaker = {
      id,
      name,
      location: typeof body.location === 'string' ? body.location.trim().slice(0, 80) : '',
      protocol,
      host,
      port,
      udn: typeof body.udn === 'string' ? body.udn.trim().slice(0, 120) : '',
      model: typeof body.model === 'string' ? body.model.trim().slice(0, 80) : '',
      friendlyName: typeof body.friendlyName === 'string' ? body.friendlyName.trim().slice(0, 80) : name,
      enabled: body.enabled !== false,
      volume: body.volume === null || body.volume === undefined ? null : body.volume,
      lastSeenAt: new Date().toISOString(),
      descriptionUrl: typeof body.descriptionUrl === 'string' && body.descriptionUrl
        ? body.descriptionUrl.trim().slice(0, 200)
        : protocol === 'dlna'
          ? `http://${host}:${port}/description.xml`
          : '',
      controlUrl: typeof body.controlUrl === 'string' ? body.controlUrl.trim().slice(0, 200) : '',
      renderingControlUrl: typeof body.renderingControlUrl === 'string'
        ? body.renderingControlUrl.trim().slice(0, 200)
        : '',
    };
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: '添加音箱',
      detail: `${name}（${protocol === 'local' ? '本机声卡' : `${host}:${port}`}）`,
      speakerIds: [id],
      source: 'system',
    });
    store.update((state) => {
      state.speakers.push(speaker);
    }, { reason: 'mutation' });
    const created = (store.state.speakers || []).find((item) => item.id === id) || speaker;
    sendJson(res, 201, snapshotWith({ speaker: created }));
  }

  async function hUpdateSpeaker(req, res, url, params) {
    const body = await readJson(req);
    const id = params.id;
    const speaker = (store.state.speakers || []).find((item) => item.id === id);
    if (!speaker) throw badRequest('NOT_FOUND', '音箱不存在', 404);
    if (Object.prototype.hasOwnProperty.call(body, 'volume') && body.volume !== null) {
      const volume = Number(body.volume);
      if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
        throw badRequest('INVALID_VOLUME', '音量必须为 0-100 的数字');
      }
    }
    store.update((state) => {
      const target = (state.speakers || []).find((item) => item.id === id);
      if (!target) return;
      for (const key of ['name', 'location', 'enabled', 'volume']) {
        if (Object.prototype.hasOwnProperty.call(body, key)) target[key] = body[key];
      }
    }, { reason: 'mutation' });
    const updated = (store.state.speakers || []).find((item) => item.id === id) || null;
    sendJson(res, 200, snapshotWith({ speaker: updated }));
  }

  async function hDeleteSpeaker(req, res, url, params) {
    const id = params.id;
    if (!(store.state.speakers || []).some((item) => item.id === id)) {
      throw badRequest('NOT_FOUND', '音箱不存在', 404);
    }
    store.update((state) => {
      state.speakers = (state.speakers || []).filter((item) => item.id !== id);
      for (const schedule of state.schedules || []) {
        const targets = (schedule.targets || []).filter((target) => target !== id);
        schedule.targets = targets.length ? targets : ['all'];
      }
      for (const override of state.calendar?.overrides || []) {
        for (const extra of override.extra || []) {
          const targets = (extra.targets || []).filter((target) => target !== id);
          extra.targets = targets.length ? targets : ['all'];
        }
      }
      if (state.runtime?.speakersStatus) delete state.runtime.speakersStatus[id];
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshot());
  }

  async function hCheckSpeaker(req, res, url, params) {
    const speaker = (store.state.speakers || []).find((item) => item.id === params.id);
    if (!speaker) throw badRequest('NOT_FOUND', '音箱不存在', 404);
    let status;
    try {
      status = await player.check(speaker);
    } catch (error) {
      status = { online: false, detail: String(error?.message || error), transport: '' };
    }
    const nowIso = new Date().toISOString();
    store.update((state) => {
      state.runtime.speakersStatus = state.runtime.speakersStatus && typeof state.runtime.speakersStatus === 'object'
        ? state.runtime.speakersStatus
        : {};
      state.runtime.speakersStatus[params.id] = {
        online: Boolean(status?.online),
        checkedAt: nowIso,
        detail: String(status?.detail || '').slice(0, 120),
        transport: String(status?.transport || '').slice(0, 20),
      };
      const target = (state.speakers || []).find((item) => item.id === params.id);
      if (target && status?.online) target.lastSeenAt = nowIso;
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshotWith({ status: store.state.runtime.speakersStatus[params.id] }));
  }

  async function hSpeakerVolume(req, res, url, params) {
    const body = await readJson(req);
    const speaker = (store.state.speakers || []).find((item) => item.id === params.id);
    if (!speaker) throw badRequest('NOT_FOUND', '音箱不存在', 404);
    const volume = Number(body.volume);
    if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
      throw badRequest('INVALID_VOLUME', '音量必须为 0-100 的数字');
    }
    const result = await player.setVolume({ volume: Math.round(volume), targets: [params.id] });
    sendJson(res, 200, snapshotWith({
      ok: (result.results || []).every((item) => item.ok) || (result.results || []).length === 0,
      volume: result.volume,
      results: result.results,
    }));
  }

  async function hTestSpeaker(req, res, url, params) {
    const speaker = (store.state.speakers || []).find((item) => item.id === params.id);
    if (!speaker) throw badRequest('NOT_FOUND', '音箱不存在', 404);
    const result = await player.play({
      bellId: TEST_BELL_ID,
      targets: [params.id],
      reason: `测试播放 · ${speaker.name}`,
      source: 'test',
      allowDisabled: true,
    });
    sendJson(res, 200, snapshotWith({ results: result.results }));
  }

  /* ---- 播放 ---- */

  async function hPlay(req, res) {
    const body = await readJson(req);
    const bellId = typeof body.bellId === 'string' ? body.bellId : '';
    if (!(store.state.bells || []).some((bell) => bell.id === bellId)) {
      throw badRequest('BELL_NOT_FOUND', '铃声不存在', 404);
    }
    let targets = body.targets;
    if (targets !== undefined && targets !== null && !Array.isArray(targets)) {
      throw badRequest('INVALID_TARGETS', 'targets 必须为音箱 id 数组或 ["all"]');
    }
    if (!Array.isArray(targets) || targets.length === 0) targets = ['all'];
    let volume = null;
    if (body.volume !== undefined && body.volume !== null) {
      const parsed = Number(body.volume);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        throw badRequest('INVALID_VOLUME', '音量必须为 0-100 的数字');
      }
      volume = Math.round(parsed);
    }
    const reason = typeof body.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 40)
      : '手动播放';
    const result = await player.play({ bellId, targets, volume, reason, source: 'manual' });
    sendJson(res, 200, snapshotWith({ results: result.results }));
  }

  async function hStop(req, res) {
    const body = await readJson(req);
    const targets = Array.isArray(body.targets) ? body.targets : null;
    const result = await player.stop({ targets });
    sendJson(res, 200, snapshotWith({ results: result.results }));
  }

  async function hVolume(req, res) {
    const body = await readJson(req);
    const volume = Number(body.volume);
    if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
      throw badRequest('INVALID_VOLUME', '音量必须为 0-100 的数字');
    }
    const targets = Array.isArray(body.targets) ? body.targets : null;
    const result = await player.setVolume({ volume: Math.round(volume), targets });
    sendJson(res, 200, snapshotWith({ results: result.results, volume: result.volume }));
  }

  /* ---- 日历 ---- */

  async function hPutCalendar(req, res) {
    const body = await readJson(req);
    if (body.termStart !== undefined && body.termStart !== '' && !isValidDateKey(body.termStart)) {
      throw badRequest('INVALID_DATE', '学期开始日期格式应为 YYYY-MM-DD');
    }
    if (body.termEnd !== undefined && body.termEnd !== '' && !isValidDateKey(body.termEnd)) {
      throw badRequest('INVALID_DATE', '学期结束日期格式应为 YYYY-MM-DD');
    }
    if (body.overrides !== undefined && !Array.isArray(body.overrides)) {
      throw badRequest('INVALID_OVERRIDES', 'overrides 必须为数组');
    }
    const probe = normalizeState(
      {
        bells: store.state.bells,
        schedules: store.state.schedules,
        calendar: {
          termStart: body.termStart,
          termEnd: body.termEnd,
          overrides: body.overrides,
        },
      },
      store.catalogBells,
    );
    store.update((state) => {
      state.calendar = probe.calendar;
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshot());
  }

  /* ---- 日志 ---- */

  async function hGetLogs(req, res, url) {
    const requested = Number(url.searchParams.get('limit'));
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(500, Math.round(requested))) : 200;
    sendJson(res, 200, { logs: (store.state.logs || []).slice(0, limit) });
  }

  async function hClearLogs(req, res) {
    store.update((state) => {
      state.logs = [];
    }, { reason: 'mutation' });
    sendJson(res, 200, snapshot());
  }

  /* ---- 备份 ---- */

  async function hExportBackup(req, res) {
    sendJson(res, 200, {
      exportedAt: new Date().toISOString(),
      version: serverInfo.version || '1.0.0',
      state: toClientState(store.state),
    });
  }

  async function hImportBackup(req, res) {
    const body = await readJson(req);
    const raw = body.state && typeof body.state === 'object' && !Array.isArray(body.state) ? body.state : body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw badRequest('INVALID_BACKUP', '备份格式不正确：缺少 state 对象');
    }
    if (!Array.isArray(raw.schedules)) {
      throw badRequest('INVALID_BACKUP', '备份格式不正确：缺少 schedules 数组');
    }
    const currentPinHash = store.state.settings.pinHash;
    const next = normalizeState(raw, store.catalogBells);
    // 契约决策：备份不含 pinHash；导入后保留当前 PIN，避免导入备份把 PIN 关掉
    next.settings.pinHash = next.settings.pinHash || currentPinHash;
    store.replace(next, { reason: 'mutation' });
    logEntry({
      type: 'system',
      level: 'info',
      result: 'ok',
      title: '导入备份',
      detail: `已恢复 ${(store.state.schedules || []).length} 条日程 / ${(store.state.speakers || []).length} 台音箱 / ${(store.state.bells || []).length} 个铃声`,
      source: 'system',
    });
    try {
      store.commit({ reason: 'mutation' });
    } catch {
      /* 忽略 */
    }
    sendJson(res, 200, snapshot());
  }

  /* ---------------- 调度器管理 ---------------- */

  function startApiScheduler({ tickMs: customTickMs = tickMs, onChange = null } = {}) {
    stopApiScheduler();
    scheduler = createScheduler({
      store,
      player,
      xiaomiTts,
      onChange,
      tickMs: customTickMs,
    });
    scheduler.start();
    return scheduler;
  }

  function stopApiScheduler() {
    if (scheduler) {
      scheduler.stop();
      scheduler = null;
    }
  }

  async function tickNow(now = new Date()) {
    if (!scheduler) return null;
    return scheduler.tick(now);
  }

  /* ---------------- 请求入口 ---------------- */

  async function handle(req, res, url) {
    const pathname = url?.pathname || '/';
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return false;
    const method = String(req.method || 'GET').toUpperCase();
    const segments = pathname.split('/').filter(Boolean);
    const parts = segments.slice(1);

    const matched = matchRoute(method, parts);
    if (!matched) {
      sendError(res, 404, 'NOT_FOUND', '接口不存在');
      return true;
    }
    if (!matched.route.open && auth && !auth.verifyRequest(req)) {
      sendError(res, 401, 'UNAUTHORIZED', '需要登录后操作');
      return true;
    }
    try {
      await matched.route.handler(req, res, url, matched.params || {});
    } catch (error) {
      if (res.headersSent || res.writableEnded) {
        try {
          res.end();
        } catch {
          /* 忽略 */
        }
        return true;
      }
      if (error instanceof ApiError) {
        sendError(res, error.status || 400, error.code || 'BAD_REQUEST', error.message);
      } else {
        console.error('[TimeMane] 接口异常', error);
        sendError(res, 500, 'INTERNAL_ERROR', '服务器内部错误，请查看控制台日志');
      }
      try {
        req.resume();
      } catch {
        /* 忽略 */
      }
    }
    return true;
  }

  return {
    handle,
    snapshot,
    broadcastState,
    startScheduler: startApiScheduler,
    stopScheduler: stopApiScheduler,
    tick: tickNow,
    get scheduler() {
      return scheduler;
    },
    /** 供测试/调试：按当前时间构造 runtime */
    buildRuntime: (now = new Date()) => buildRuntime(store.state, { ...runtimeCtx, now }),
    tickMs,
    dateKey,
  };
}
