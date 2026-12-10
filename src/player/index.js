/**
 * 播放编排（player）
 * - 目标解析：["all"]/空 → 所有启用音箱；protocol:"local" → 服务器本机声卡
 * - dryRun（模拟模式）→ 不发包，detail「模拟播放」，照常写日志与 runtime.playing
 * - 无目标时：settings.localFallback → 本机声卡兜底；否则返回失败
 * - 单个音箱超时 8s、失败重试 1 次；单台失败不影响其它音箱
 * - 播放成功设置 runtime.playing（到时自动清空并广播）
 * - 音量优先级：schedule.volume → speaker.volume → settings.defaultVolume
 * - 音频 URL 必须用局域网 IP（由 server 注入 getAudioBaseUrl）
 */
import path from 'node:path';
import crypto from 'node:crypto';

import { ASSETS_BELLS_DIR, TEST_BELL_ID } from '../core/catalog.js';
import { addLog } from '../store.js';
import { createDlnaClient } from './dlna.js';
import { createLocalPlayer } from './local.js';
import { discover as ssdpDiscover } from './ssdp.js';
import { fetchDescription } from './upnp.js';

/** 单音箱单次播放/停止/音量操作超时 */
export const SPEAKER_TIMEOUT_MS = 8000;
/** 探测设备端口列表（小爱/常见 DLNA 设备） */
export const COMMON_PORTS = [9999, 8080, 49152, 49153, 49154, 5000, 49155];

const MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};

function clampVolume(value, fallback = 60) {
  const number = Number(value);
  if (!Number.isFinite(number)) return Math.max(0, Math.min(100, Math.round(Number(fallback) || 60)));
  return Math.max(0, Math.min(100, Math.round(number)));
}

function errorDetail(error) {
  const text = String(error?.detail || error?.message || error || '未知错误');
  return text.slice(0, 300);
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message || `操作超时（${ms}ms）`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 虚拟「本机声卡」音箱（localFallback 兜底时使用） */
function localFallbackSpeaker() {
  return {
    id: 'local-native',
    name: '服务器本机声卡',
    location: '',
    protocol: 'local',
    host: '127.0.0.1',
    port: 0,
    udn: '',
    model: '',
    friendlyName: '本机声卡',
    enabled: true,
    volume: null,
  };
}

/** 清洗用户输入的主机名/IP */
export function sanitizeHost(value) {
  let host = String(value || '').trim().toLowerCase();
  host = host.replace(/^https?:\/\//, '');
  host = host.split('/')[0];
  host = host.split('?')[0];
  // 去掉端口（如果用户误填 host:port）
  if (/^[^:]+:\d+$/.test(host)) host = host.split(':')[0];
  if (!host) return '';
  if (!/^[a-z0-9.-]+$/.test(host)) return '';
  return host.slice(0, 80);
}

/**
 * 创建播放器
 * @param {{store: object, getAudioBaseUrl: () => string}} options
 */
export function createPlayer({ store, getAudioBaseUrl = () => 'http://127.0.0.1:8787' } = {}) {
  if (!store) throw new Error('createPlayer 需要 store');

  /** @type {Map<string, {client: object, descriptionUrl: string}>} */
  const dlnaClients = new Map();
  const localPlayer = createLocalPlayer();

  let playSeq = 0;
  let playingTimer = null;
  let disposed = false;

  function state() {
    return store.state;
  }

  function commitPlaying() {
    try {
      store.commit({ reason: 'playing' });
    } catch (error) {
      console.error('[TimeMane] 播放状态保存失败', error);
    }
  }

  function clearPlayingTimer() {
    if (playingTimer) {
      clearTimeout(playingTimer);
      playingTimer = null;
    }
  }

  function setPlaying({ bell, reason, source, speakerIds, results }) {
    const durationMs = Math.max(500, Number(bell.durationMs) || 3000);
    const startedAtMs = Date.now();
    state().runtime.playing = {
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      bellId: bell.id,
      bellName: bell.name,
      reason,
      source,
      targets: speakerIds,
      durationMs,
      endsAtMs: startedAtMs + durationMs,
      results,
    };
    clearPlayingTimer();
    const seq = playSeq;
    playingTimer = setTimeout(
      () => {
        playingTimer = null;
        if (disposed || seq !== playSeq) return;
        const current = state();
        if (!current.runtime.playing) return;
        current.runtime.playing = null;
        commitPlaying();
      },
      durationMs + 300,
    );
    if (typeof playingTimer.unref === 'function') playingTimer.unref();
  }

  function audioBase() {
    return String(getAudioBaseUrl() || '').replace(/\/+$/, '');
  }

  /** 生成主音频 URL + 备用音频（wav）URL */
  function resolveAudio(bell) {
    const base = audioBase();
    const preferMp3 = state().settings.preferMp3 !== false;
    if (!bell) return null;
    if (bell.kind === 'builtin') {
      const candidates = [];
      if (preferMp3 && bell.mp3) candidates.push({ file: bell.mp3, mime: 'audio/mpeg' });
      if (bell.wav) candidates.push({ file: bell.wav, mime: 'audio/wav' });
      if (!preferMp3 && bell.mp3) candidates.push({ file: bell.mp3, mime: 'audio/mpeg' });
      if (!candidates.length) return null;
      const primary = candidates[0];
      const fallback = candidates[1] || null;
      return {
        url: `${base}/audio/builtin/${encodeURIComponent(primary.file)}`,
        mime: primary.mime,
        fallbackUrl: fallback ? `${base}/audio/builtin/${encodeURIComponent(fallback.file)}` : null,
        fallbackMime: fallback ? fallback.mime : null,
      };
    }
    if (!bell.file) return null;
    const ext = path.extname(bell.file).toLowerCase();
    return {
      url: `${base}/audio/upload/${encodeURIComponent(bell.file)}`,
      mime: bell.mime || MIME_BY_EXT[ext] || 'audio/mpeg',
      fallbackUrl: null,
      fallbackMime: null,
    };
  }

  /** 本机播放所需的本地文件路径 */
  function resolveLocalFile(bell, targetSpeaker) {
    if (!bell) return null;
    if (bell.kind === 'builtin') {
      const file = bell.wav || bell.mp3;
      return file ? path.join(ASSETS_BELLS_DIR, file) : null;
    }
    if (!bell.file) return null;
    const uploadDir = targetSpeaker?.uploadDir || store.uploadDir;
    return path.join(uploadDir, bell.file);
  }

  function getDlnaClient(speaker) {
    const url = speaker.descriptionUrl
      || `http://${speaker.host}:${Number(speaker.port) || 9999}/description.xml`;
    const cached = dlnaClients.get(speaker.id);
    if (cached && cached.descriptionUrl === url) return cached.client;
    if (cached?.client?.invalidate) {
      try {
        cached.client.invalidate();
      } catch {
        /* 忽略 */
      }
    }
    const client = createDlnaClient(url);
    dlnaClients.set(speaker.id, { client, descriptionUrl: url });
    return client;
  }

  function invalidateClient(speakerId) {
    const cached = dlnaClients.get(speakerId);
    if (cached?.client?.invalidate) {
      try {
        cached.client.invalidate();
      } catch {
        /* 忽略 */
      }
    }
    dlnaClients.delete(speakerId);
  }

  /**
   * 解析播放目标
   * @param {string[]|null|undefined} targets
   * @param {{includeDisabled?: boolean}} [options]
   */
  function resolveTargets(targets, { includeDisabled = false } = {}) {
    const current = state();
    const allSpeakers = (current.speakers || []).filter((s) => includeDisabled || s.enabled !== false);
    const list = Array.isArray(targets) ? targets.filter((t) => typeof t === 'string') : [];
    if (!list.length || list.includes('all')) {
      return { speakers: allSpeakers, missing: [] };
    }
    const wanted = [...new Set(list.filter((t) => t !== 'all'))];
    const available = new Set(allSpeakers.map((s) => s.id));
    const missing = wanted.filter((id) => !available.has(id));
    return { speakers: allSpeakers.filter((s) => wanted.includes(s.id)), missing };
  }

  function resolveVolume(scheduleVolume) {
    const current = state();
    return (speaker) => {
      const value = scheduleVolume ?? speaker?.volume ?? current.settings.defaultVolume ?? 60;
      return clampVolume(value, current.settings.defaultVolume);
    };
  }

  async function stopDevices(speakers) {
    const dryRun = state().settings.dryRun === true;
    const results = await Promise.all(
      speakers.map(async (speaker) => {
        try {
          if (dryRun) {
            return { speakerId: speaker.id, speakerName: speaker.name, ok: true, detail: '模拟停止（未发送指令）' };
          }
          if (speaker.protocol === 'local') {
            const result = localPlayer.stop();
            return { speakerId: speaker.id, speakerName: speaker.name, ok: true, detail: result.detail || '已停止本机播放' };
          }
          const client = getDlnaClient(speaker);
          await withTimeout(client.stop(), SPEAKER_TIMEOUT_MS, `${speaker.name} 停止超时`);
          return { speakerId: speaker.id, speakerName: speaker.name, ok: true, detail: '已停止' };
        } catch (error) {
          invalidateClient(speaker.id);
          return { speakerId: speaker.id, speakerName: speaker.name, ok: false, detail: errorDetail(error) };
        }
      }),
    );
    return results;
  }

  async function runOneSpeaker(speaker, bell, volumeResolver) {
    const current = state();
    const dryRun = current.settings.dryRun === true;
    const targetVolume = volumeResolver(speaker);
    const bellId = bell.id;

    const attempt = async () => {
      if (dryRun) return { ok: true, detail: '模拟播放（未发送音频）' };
      if (speaker.protocol === 'local') {
        const file = resolveLocalFile(bell, speaker);
        if (!file) return { ok: false, detail: '铃声缺少本地音频文件' };
        return localPlayer.play({ file, durationMs: bell.durationMs, volume: targetVolume });
      }
      const audio = resolveAudio(bell);
      if (!audio) return { ok: false, detail: '铃声缺少音频文件' };
      const client = getDlnaClient(speaker);
      await withTimeout(
        client.play(audio.url, {
          title: bell.name,
          mime: audio.mime,
          volume: targetVolume,
          fallbackUrl: audio.fallbackUrl,
          fallbackMime: audio.fallbackMime,
        }),
        SPEAKER_TIMEOUT_MS,
        `${speaker.name} 播放超时（${SPEAKER_TIMEOUT_MS}ms）`,
      );
      return { ok: true, detail: '播放成功' };
    };

    let lastError = null;
    for (let attemptIndex = 0; attemptIndex < 2; attemptIndex += 1) {
      try {
        const result = await attempt();
        return {
          speakerId: speaker.id,
          speakerName: speaker.name,
          ok: result.ok !== false,
          detail: result.detail || (result.ok === false ? '播放失败' : '播放成功'),
        };
      } catch (error) {
        lastError = error;
        if (speaker.protocol === 'dlna') invalidateClient(speaker.id);
      }
    }
    return {
      speakerId: speaker.id,
      speakerName: speaker.name,
      ok: false,
      detail: errorDetail(lastError),
    };
  }

  function recordSpeakerStatus(results) {
    const current = state();
    const nowIso = new Date().toISOString();
    current.runtime.speakersStatus = current.runtime.speakersStatus && typeof current.runtime.speakersStatus === 'object'
      ? current.runtime.speakersStatus
      : {};
    for (const result of results) {
      if (!result.speakerId) continue;
      const status = {
        online: Boolean(result.ok),
        checkedAt: nowIso,
        detail: String(result.detail || '').slice(0, 120),
        transport: result.ok ? 'PLAYING' : '',
      };
      current.runtime.speakersStatus[result.speakerId] = status;
      if (result.ok) {
        const speaker = (current.speakers || []).find((s) => s.id === result.speakerId);
        if (speaker) speaker.lastSeenAt = nowIso;
      }
    }
  }

  async function play({
    bell = null,
    bellId = '',
    targets = null,
    volume = null,
    reason = '手动播放',
    source = 'manual',
    scheduleId = '',
    late = false,
    allowDisabled = false,
  } = {}) {
    const current = state();
    const targetBell = bell || (current.bells || []).find((b) => b.id === bellId);
    if (!targetBell) {
      addLog(store, {
        type: 'play',
        level: 'warn',
        result: 'fail',
        title: '播放失败',
        detail: `铃声不存在：${bellId || '（未指定）'}`,
        bellId: bellId || '',
        source,
      });
      commitPlaying();
      return { results: [{ speakerId: '', speakerName: '', ok: false, detail: '铃声不存在' }] };
    }

    // 新的播放请求：取消上一轮、清空 playing、尽力停止正在发声的设备
    playSeq += 1;
    const seq = playSeq;
    clearPlayingTimer();
    const previousSpeakers = (current.speakers || []).filter((s) => s.enabled !== false);
    current.runtime.playing = null;
    try {
      await stopDevices(previousSpeakers);
    } catch {
      /* 停止旧播放失败不阻塞新播放 */
    }
    if (seq !== playSeq) {
      return { results: [{ speakerId: '', speakerName: '', ok: false, detail: '已被新的播放请求取消' }] };
    }

    const { speakers, missing } = resolveTargets(targets, { includeDisabled: allowDisabled });
    let list = speakers;
    let usedLocalFallback = false;
    if (!list.length && current.settings.localFallback) {
      list = [localFallbackSpeaker()];
      usedLocalFallback = true;
    }

    if (!list.length) {
      const missingText = missing.length ? `（引用不存在的音箱：${missing.slice(0, 3).join('、')}）` : '';
      const results = [
        {
          speakerId: '',
          speakerName: '（无目标）',
          ok: false,
          detail: `没有可用的音箱，已跳过播放${missingText}`,
        },
      ];
      addLog(store, {
        type: 'play',
        level: 'warn',
        result: 'fail',
        title: `${reason} · ${targetBell.name}`,
        detail: results[0].detail,
        bellId: targetBell.id,
        scheduleId,
        speakerIds: [],
        source,
      });
      commitPlaying();
      return { results };
    }

    const volumeResolver = resolveVolume(volume);
    const results = await Promise.all(list.map((speaker) => runOneSpeaker(speaker, targetBell, volumeResolver)));
    if (seq !== playSeq) {
      return { results: results.map((r) => ({ ...r, detail: '已被新的播放请求取消' })) };
    }

    recordSpeakerStatus(results);
    const okResults = results.filter((r) => r.ok);
    const allOk = okResults.length === results.length && results.length > 0;
    const level = allOk ? 'info' : okResults.length > 0 ? 'warn' : 'error';
    const resultCode = allOk ? 'ok' : okResults.length > 0 ? 'warn' : 'fail';
    const detailParts = results.map((r) => {
      const name = r.speakerName || '未知音箱';
      return r.ok ? `${name} 播放成功` : `${name} 失败：${r.detail}`;
    });
    if (missing.length) detailParts.push(`跳过不存在的音箱：${missing.slice(0, 3).join('、')}`);
    if (usedLocalFallback) detailParts.push('音箱不可用，已本机声卡兜底');
    addLog(store, {
      type: 'play',
      level,
      result: resultCode,
      title: `${reason} · ${targetBell.name}${late ? '（补播）' : ''}`,
      detail: detailParts.join('；').slice(0, 300),
      bellId: targetBell.id,
      scheduleId,
      speakerIds: results.map((r) => r.speakerId).filter(Boolean),
      source,
    });

    if (okResults.length > 0) {
      setPlaying({
        bell: targetBell,
        reason,
        source,
        speakerIds: okResults.map((r) => r.speakerId),
        results,
      });
    }
    commitPlaying();
    return { results };
  }

  async function stop({ targets = null, silent = false } = {}) {
    playSeq += 1;
    clearPlayingTimer();
    const current = state();
    const { speakers } = resolveTargets(targets);
    const list = speakers.length ? speakers : (current.speakers || []).filter((s) => s.enabled !== false);
    const results = await stopDevices(list);
    const hadPlaying = Boolean(current.runtime.playing);
    current.runtime.playing = null;
    const nowIso = new Date().toISOString();
    current.runtime.speakersStatus = current.runtime.speakersStatus && typeof current.runtime.speakersStatus === 'object'
      ? current.runtime.speakersStatus
      : {};
    for (const result of results) {
      if (!result.speakerId) continue;
      current.runtime.speakersStatus[result.speakerId] = {
        online: Boolean(result.ok),
        checkedAt: nowIso,
        detail: String(result.detail || '').slice(0, 120),
        transport: 'STOPPED',
      };
    }
    if (!silent) {
      addLog(store, {
        type: 'stop',
        level: 'info',
        result: 'ok',
        title: '停止播放',
        detail: results.length
          ? results.map((r) => `${r.speakerName || '音箱'} ${r.ok ? '已停止' : `停止失败：${r.detail}`}`).join('；').slice(0, 300)
          : '没有需要停止的音箱',
        speakerIds: results.map((r) => r.speakerId).filter(Boolean),
        source: 'manual',
      });
    }
    commitPlaying();
    return { results, hadPlaying };
  }

  async function setVolume({ volume, targets = null } = {}) {
    const current = state();
    const targetVolume = clampVolume(volume, current.settings.defaultVolume);
    const targetList = Array.isArray(targets) ? targets.filter((t) => typeof t === 'string') : [];
    const all = !targetList.length || targetList.includes('all');
    const { speakers } = resolveTargets(all ? ['all'] : targetList, { includeDisabled: !all });
    const dryRun = current.settings.dryRun === true;
    const results = await Promise.all(
      speakers.map(async (speaker) => {
        if (speaker.protocol !== 'local') speaker.volume = targetVolume;
        try {
          if (dryRun) {
            return { speakerId: speaker.id, speakerName: speaker.name, ok: true, detail: '模拟设置音量（未发送指令）' };
          }
          if (speaker.protocol === 'local') {
            return {
              speakerId: speaker.id,
              speakerName: speaker.name,
              ok: true,
              detail: '本机音量由系统控制，已记录设置值',
            };
          }
          const client = getDlnaClient(speaker);
          await withTimeout(client.setVolume(targetVolume), SPEAKER_TIMEOUT_MS, `${speaker.name} 音量设置超时`);
          return { speakerId: speaker.id, speakerName: speaker.name, ok: true, detail: `音量已设为 ${targetVolume}` };
        } catch (error) {
          invalidateClient(speaker.id);
          return { speakerId: speaker.id, speakerName: speaker.name, ok: false, detail: errorDetail(error) };
        }
      }),
    );
    if (all) current.settings.defaultVolume = targetVolume;
    addLog(store, {
      type: 'volume',
      level: 'info',
      result: results.some((r) => r.ok) || results.length === 0 ? 'ok' : 'fail',
      title: '调整音量',
      detail: `音量 ${targetVolume}${all ? '（全部音箱）' : ''}`,
      speakerIds: results.map((r) => r.speakerId).filter(Boolean),
      source: 'manual',
    });
    commitPlaying();
    return { results, volume: targetVolume };
  }

  async function check(speaker) {
    const current = state();
    if (!speaker) return { online: false, detail: '音箱不存在', transport: '' };
    if (speaker.protocol === 'local') return localPlayer.check();
    if (current.settings.dryRun === true) {
      return { online: true, detail: '模拟模式（未实际探测设备）', transport: '' };
    }
    try {
      const client = getDlnaClient(speaker);
      const description = await withTimeout(client.getDescription(), 6000, `${speaker.name} 设备描述超时`);
      let transport = '';
      try {
        const info = await withTimeout(client.getTransportInfo(), 3000, '状态查询超时');
        transport = info?.state || '';
      } catch {
        transport = '';
      }
      return {
        online: true,
        detail: `在线${description?.modelName ? `（${description.modelName}）` : ''}`,
        transport,
      };
    } catch (error) {
      invalidateClient(speaker.id);
      return { online: false, detail: errorDetail(error), transport: '' };
    }
  }

  /** SSDP 发现 + 解析描述，返回渲染器列表 */
  async function discoverAll({ timeoutMs = 3000 } = {}) {
    let responses = [];
    try {
      responses = await ssdpDiscover({ timeoutMs });
    } catch {
      responses = [];
    }
    const candidates = responses.filter((item) => item && item.location);
    const seen = new Set();
    const found = [];
    const tasks = candidates.slice(0, 16).map(async (candidate) => {
      const key = candidate.udn || candidate.location;
      if (seen.has(key)) return null;
      seen.add(key);
      let description = null;
      try {
        description = await fetchDescription(candidate.location, { timeoutMs: 3000 });
      } catch {
        description = null;
      }
      const looksLikeRenderer = description
        ? Boolean(description.avTransport)
        : /MediaRenderer/i.test(`${candidate.st || ''} ${candidate.usn || ''}`);
      if (!looksLikeRenderer) return null;
      return {
        udn: description?.udn || candidate.udn || '',
        friendlyName: description?.friendlyName || '',
        modelName: description?.modelName || '',
        host: candidate.host || '',
        port: candidate.port || 0,
        location: candidate.location,
        descriptionUrl: candidate.location,
        st: candidate.st || '',
        server: candidate.server || '',
      };
    });
    for (const item of await Promise.all(tasks)) {
      if (item) found.push(item);
    }
    // 二次去重（udn 优先）
    const byKey = new Map();
    for (const item of found) {
      const key = item.udn || item.descriptionUrl;
      if (!byKey.has(key)) byKey.set(key, item);
    }
    return [...byKey.values()];
  }

  async function tryProbeUrl(url) {
    try {
      const description = await fetchDescription(url, { timeoutMs: 1200 });
      if (!description.avTransport) return null;
      return description;
    } catch {
      return null;
    }
  }

  /** 手工探测某 IP/端口 是否为 DLNA 渲染器 */
  async function probe(host, port) {
    const cleanHost = sanitizeHost(host);
    if (!cleanHost) return null;
    const ports = [];
    const wantedPort = Number(port);
    if (Number.isFinite(wantedPort) && wantedPort > 0 && wantedPort < 65536) ports.push(Math.round(wantedPort));
    for (const common of COMMON_PORTS) {
      if (!ports.includes(common)) ports.push(common);
    }
    for (const targetPort of ports) {
      for (const pathname of ['/description.xml', '/']) {
        const url = `http://${cleanHost}:${targetPort}${pathname}`;
        const description = await tryProbeUrl(url);
        if (!description) continue;
        return {
          udn: description.udn || '',
          friendlyName: description.friendlyName || '',
          modelName: description.modelName || '',
          host: cleanHost,
          port: targetPort,
          location: url,
          descriptionUrl: url,
        };
      }
    }
    return null;
  }

  function dispose() {
    disposed = true;
    playSeq += 1;
    clearPlayingTimer();
    try {
      localPlayer.dispose();
    } catch {
      /* 忽略 */
    }
    dlnaClients.clear();
  }

  return {
    play,
    stop,
    setVolume,
    check,
    discover: discoverAll,
    probe,
    dispose,
    /** 生成稳定音箱 id：spk- + sha1(udn || host:port).slice(0,8) */
    speakerIdFor(udn, host, port) {
      const raw = udn ? String(udn) : `${host || '0.0.0.0'}:${Number(port) || 9999}`;
      return `spk-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8)}`;
    },
    testBellId: TEST_BELL_ID,
  };
}
