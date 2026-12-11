/**
 * 状态模型：默认值、校验/归一化、模板、ID 生成。
 * 该模块为纯函数（除时间戳外无副作用），供 store / api / 测试复用。
 */
import { BUILTIN_BELLS, loadBellCatalog } from './catalog.js';

export const SCHEMA_VERSION = 1;

/** 日程类型 */
export const SCHEDULE_TYPES = [
  'class',
  'break',
  'pre',
  'lunch',
  'dismiss',
  'activity',
  'notice',
  'emergency',
  'custom',
];

export const TYPE_LABELS = {
  class: '上课',
  break: '下课',
  pre: '预备',
  lunch: '午休',
  dismiss: '放学',
  activity: '活动',
  notice: '提示',
  emergency: '紧急',
  custom: '自定义',
  /** 派生类型：不是可创建的日程类型，只用于展示「上课铃后自动响的正式铃」 */
  formal: '正式铃',
};

/** 类型 → 默认内置铃声 */
export const TYPE_DEFAULT_BELL = {
  class: 'builtin-class',
  break: 'builtin-break',
  pre: 'builtin-pre',
  lunch: 'builtin-lunch',
  dismiss: 'builtin-dismiss',
  activity: 'builtin-assembly',
  notice: 'builtin-notice',
  emergency: 'builtin-emergency',
  custom: 'builtin-notice',
};

export const WEEKDAY_LABELS = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

export const DEFAULT_SETTINGS = {
  schoolName: '示范学校',
  consoleName: '总控台',
  timezone: 'Asia/Shanghai',
  pinHash: '',
  defaultVolume: 60,
  muteAll: false,
  dryRun: false,
  localFallback: false,
  autoDiscover: true,
  preferMp3: true,
  theme: 'dark',
  /** 小米云端语音播报（可选，默认关闭；账号配置在 data/xiaomi-tts.json） */
  xiaomiTts: {
    enabled: false,
    dids: [],
    prefix: '',
    suffix: '',
  },
  /**
   * 正式铃：每条「上课」日程响后 offsetMinutes 分钟，自动再响一次正式铃。
   * 由调度器派生，不占用日程表；关闭后只响原来的上课铃。
   */
  formalBell: {
    enabled: true,
    offsetMinutes: 2,
    bellId: 'builtin-formal',
    /** null = 跟随所属日程的音量 */
    volume: null,
  },
  /** AI 调整课表（OpenAI 兼容接口；API Key 单独存在 data/ai.json，不进入状态/备份） */
  ai: {
    enabled: false,
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  },
  /** 最近一次「按节次生成整份作息」的参数（供 AI 微调 / 再次生成） */
  timetable: {
    config: null,
    appliedAt: '',
  },
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

let idSeq = 0;

/**
 * 生成短 ID：前缀 + 时间戳后 8 位 + 随机 4 位 + 自增序号
 * @param {string} prefix
 */
export function newId(prefix = 'id') {
  idSeq = (idSeq + 1) % 1000;
  const t = Date.now().toString(36).slice(-6);
  const r = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${t}${r}${String(idSeq).padStart(2, '0')}`;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asString(v, fallback = '', maxLen = 200) {
  if (typeof v !== 'string') return fallback;
  return v.trim().slice(0, maxLen);
}

function asBool(v, fallback = false) {
  return typeof v === 'boolean' ? v : fallback;
}

function asInt(v, fallback, min, max) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function asNumberOrNull(v, fallback = null, min = 0, max = 100) {
  if (v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 归一化「小爱云端语音播报」设置 */
export function normalizeXiaomiTts(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const dids = Array.isArray(src.dids)
    ? [...new Set(src.dids.map((id) => asString(id, '', 80)).filter(Boolean))]
    : [];
  const channel = src.channel === 'miot' ? 'miot' : 'mina';
  return {
    enabled: asBool(src.enabled, false),
    dids,
    prefix: asString(src.prefix, '', 20),
    suffix: asString(src.suffix, '', 20),
    // 播报通道：mina = 小米官方云 TTS（推荐）；miot = 兼容旧设备的 MIoT play-text 动作
    channel,
  };
}

/** 归一化「正式铃」设置（上课铃后自动再响一次） */
export function normalizeFormalBell(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    enabled: asBool(src.enabled, DEFAULT_SETTINGS.formalBell.enabled),
    offsetMinutes: asInt(src.offsetMinutes, DEFAULT_SETTINGS.formalBell.offsetMinutes, 1, 15),
    bellId: asString(src.bellId, DEFAULT_SETTINGS.formalBell.bellId, 80) || DEFAULT_SETTINGS.formalBell.bellId,
    volume: asNumberOrNull(src.volume, null, 0, 100),
  };
}

/**
 * 归一化「单条日程的正式铃覆盖」。
 * 返回 undefined 表示完全跟随全局正式铃设置；只有显式覆盖的字段才保留：
 * - enabled: false 表示这条日程不派生正式铃（true 视为跟随全局，不落库）
 * - offsetMinutes / bellId / volume：覆盖全局对应值
 */
export function normalizeScheduleFormal(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  if (raw.enabled === false) out.enabled = false;
  if (raw.offsetMinutes !== undefined && raw.offsetMinutes !== null) {
    const offset = Number(raw.offsetMinutes);
    if (Number.isFinite(offset)) {
      out.offsetMinutes = Math.min(15, Math.max(1, Math.round(offset)));
    }
  }
  if (typeof raw.bellId === 'string' && raw.bellId.trim()) {
    out.bellId = raw.bellId.trim().slice(0, 80);
  }
  if (raw.volume !== undefined && raw.volume !== null) {
    const volume = Number(raw.volume);
    if (Number.isFinite(volume) && volume >= 0 && volume <= 100) {
      out.volume = Math.round(volume);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** 归一化「AI 调整课表」设置（API Key 存放在 data/ai.json，不进入状态与备份） */
export function normalizeAiSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const baseUrl = asString(src.baseUrl, DEFAULT_SETTINGS.ai.baseUrl, 200).replace(/\/+$/, '');
  return {
    enabled: asBool(src.enabled, false),
    baseUrl: /^https?:\/\/\S+$/i.test(baseUrl) ? baseUrl : DEFAULT_SETTINGS.ai.baseUrl,
    model: asString(src.model, DEFAULT_SETTINGS.ai.model, 80) || DEFAULT_SETTINGS.ai.model,
  };
}

/** 归一化「节次作息生成参数」（结构由 timetable 模块解释，这里只做保留） */
export function normalizeTimetableSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const config = isPlainObject(src.config) ? { ...src.config } : null;
  return { config, appliedAt: asString(src.appliedAt, '', 40) };
}

/** 校验时间（输入允许 8:5 / 08:05，输出统一补零为 HH:MM） */
export function isValidTime(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(v.trim());
  if (!m) return false;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h >= 0 && h <= 23 && min >= 0 && min <= 59;
}

/** 规范化 HH:MM（补零） */
export function normalizeTime(v) {
  if (!isValidTime(v)) return null;
  const [h, m] = v.trim().split(':').map(Number);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** 校验 YYYY-MM-DD */
export function isValidDateKey(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return (
    d.getFullYear() === Number(m[1]) &&
    d.getMonth() === Number(m[2]) - 1 &&
    d.getDate() === Number(m[3])
  );
}

/** 日程按时间排序 */
export function sortSchedules(list) {
  return [...list].sort((a, b) => {
    if (a.time !== b.time) return a.time < b.time ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

export function createEmptyRuntime() {
  return {
    fired: {},
    playing: null,
    speakersStatus: {},
    lastTickAt: '',
  };
}

/* ------------------------------------------------------------------ */
/* 默认状态                                                            */
/* ------------------------------------------------------------------ */

/**
 * 创建默认状态
 * @param {object[]} [bells] 铃声列表（来自 loadBellCatalog().bells）
 * @param {object} [settings]
 */
export function createState(bells = null, settings = {}) {
  const list = Array.isArray(bells) && bells.length ? bells : BUILTIN_BELLS.map(builtinBellToStateSafe);
  const mergedSettings = { ...DEFAULT_SETTINGS, ...settings };
  mergedSettings.xiaomiTts = {
    ...DEFAULT_SETTINGS.xiaomiTts,
    ...(isPlainObject(settings.xiaomiTts) ? settings.xiaomiTts : {}),
    dids: Array.isArray(settings.xiaomiTts?.dids) ? [...settings.xiaomiTts.dids] : [],
  };
  mergedSettings.formalBell = {
    ...DEFAULT_SETTINGS.formalBell,
    ...(isPlainObject(settings.formalBell) ? settings.formalBell : {}),
  };
  mergedSettings.ai = { ...DEFAULT_SETTINGS.ai, ...(isPlainObject(settings.ai) ? settings.ai : {}) };
  mergedSettings.timetable = {
    ...DEFAULT_SETTINGS.timetable,
    ...(isPlainObject(settings.timetable) ? settings.timetable : {}),
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    version: 1,
    updatedAt: new Date().toISOString(),
    settings: mergedSettings,
    bells: list.map((b) => ({ ...b })),
    speakers: [],
    schedules: [],
    calendar: { termStart: '', termEnd: '', overrides: [] },
    logs: [],
    runtime: createEmptyRuntime(),
  };
}

function builtinBellToStateSafe(def) {
  return {
    id: def.id,
    name: def.name,
    kind: 'builtin',
    desc: def.desc,
    durationMs: def.durationMs,
    wav: def.wav,
    mp3: def.mp3,
  };
}

/* ------------------------------------------------------------------ */
/* 归一化                                                              */
/* ------------------------------------------------------------------ */

/**
 * 把任意来源的数据（磁盘、导入备份、旧版本）归一化成合法状态。
 * 不抛异常：非法条目被丢弃或替换为安全默认值。
 * @param {any} raw
 * @param {object[]} [catalogBells] 内置铃声（loadBellCatalog().bells）
 * @param {{ keepEphemeral?: boolean }} [options]
 *        keepEphemeral=true 时保留 runtime.playing/speakersStatus/lastTickAt，
 *        供「每次写操作后重新校验整份状态」的 store.update 使用。
 */
export function normalizeState(raw, catalogBells = null, options = {}) {
  const keepEphemeral = options.keepEphemeral === true;
  const src = isPlainObject(raw) ? raw : {};
  const builtinList =
    Array.isArray(catalogBells) && catalogBells.length
      ? catalogBells
      : BUILTIN_BELLS.map((b) => builtinBellToStateSafe(b));

  /* ---- 铃声库：内置来自目录，用户可改名；自定义来自上传记录 ---- */
  const bells = [];
  const bellIds = new Set();
  for (const def of builtinList) {
    if (!def || typeof def.id !== 'string') continue;
    bells.push({ ...def, kind: 'builtin' });
    bellIds.add(def.id);
  }
  const rawBells = Array.isArray(src.bells) ? src.bells : [];
  for (const rb of rawBells) {
    if (!isPlainObject(rb) || typeof rb.id !== 'string') continue;
    if (bellIds.has(rb.id)) {
      // 内置铃声仅允许改显示名
      const target = bells.find((b) => b.id === rb.id);
      if (target && typeof rb.name === 'string' && rb.name.trim()) {
        target.name = asString(rb.name, target.name, 40);
      }
      continue;
    }
    const file = asString(rb.file, '', 200);
    if (rb.kind === 'upload' && file && !file.includes('..')) {
      bells.push({
        id: rb.id,
        name: asString(rb.name, '自定义铃声', 40) || '自定义铃声',
        kind: 'upload',
        desc: asString(rb.desc, '', 200),
        durationMs: asInt(rb.durationMs, 3000, 200, 3600_000),
        file,
        mime: asString(rb.mime, 'audio/mpeg', 60),
        sizeBytes: asInt(rb.sizeBytes, 0, 0, 200 * 1024 * 1024),
        uploadedAt: asString(rb.uploadedAt, '', 40),
      });
      bellIds.add(rb.id);
    }
  }
  const defaultBellId = bells.find((b) => b.kind === 'builtin')?.id || bells[0]?.id || '';
  const bellName = (id) => bells.find((b) => b.id === id)?.name || '';

  /* ---- 设置 ---- */
  const rs = isPlainObject(src.settings) ? src.settings : {};
  const settings = {
    schoolName: asString(rs.schoolName, DEFAULT_SETTINGS.schoolName, 40) || DEFAULT_SETTINGS.schoolName,
    consoleName: asString(rs.consoleName, DEFAULT_SETTINGS.consoleName, 20) || DEFAULT_SETTINGS.consoleName,
    timezone: asString(rs.timezone, DEFAULT_SETTINGS.timezone, 60) || DEFAULT_SETTINGS.timezone,
    pinHash: typeof rs.pinHash === 'string' && /^[0-9a-f]{64}$/.test(rs.pinHash) ? rs.pinHash : '',
    defaultVolume: asInt(rs.defaultVolume, DEFAULT_SETTINGS.defaultVolume, 0, 100),
    muteAll: asBool(rs.muteAll, DEFAULT_SETTINGS.muteAll),
    dryRun: asBool(rs.dryRun, DEFAULT_SETTINGS.dryRun),
    localFallback: asBool(rs.localFallback, DEFAULT_SETTINGS.localFallback),
    autoDiscover: asBool(rs.autoDiscover, DEFAULT_SETTINGS.autoDiscover),
    preferMp3: asBool(rs.preferMp3, DEFAULT_SETTINGS.preferMp3),
    theme: rs.theme === 'light' ? 'light' : 'dark',
    xiaomiTts: normalizeXiaomiTts(rs.xiaomiTts),
    formalBell: normalizeFormalBell(rs.formalBell),
    ai: normalizeAiSettings(rs.ai),
    timetable: normalizeTimetableSettings(rs.timetable),
  };
  // 正式铃引用的铃声必须存在；旧数据/被删铃声时回退
  if (!bellIds.has(settings.formalBell.bellId)) {
    settings.formalBell.bellId = bellIds.has('builtin-formal') ? 'builtin-formal' : defaultBellId;
  }

  /* ---- 音箱 ---- */
  const seenSpeakerIds = new Set();
  const speakers = [];
  for (const rsp of Array.isArray(src.speakers) ? src.speakers : []) {
    if (!isPlainObject(rsp)) continue;
    let id = asString(rsp.id, '', 80);
    if (!id || seenSpeakerIds.has(id)) id = newId('spk');
    const protocol = rsp.protocol === 'local' ? 'local' : 'dlna';
    const host = asString(rsp.host, '', 80) || '127.0.0.1';
    const port = asInt(rsp.port, protocol === 'local' ? 0 : 9999, 0, 65535);
    speakers.push({
      id,
      name: asString(rsp.name, '未命名音箱', 40) || '未命名音箱',
      location: asString(rsp.location, '', 80),
      protocol,
      host,
      port,
      udn: asString(rsp.udn, '', 120),
      model: asString(rsp.model, '', 80),
      friendlyName: asString(rsp.friendlyName, '', 80),
      enabled: asBool(rsp.enabled, true),
      volume: asNumberOrNull(rsp.volume, null, 0, 100),
      lastSeenAt: asString(rsp.lastSeenAt, '', 40),
      descriptionUrl: asString(rsp.descriptionUrl, '', 200),
      controlUrl: asString(rsp.controlUrl, '', 200),
      renderingControlUrl: asString(rsp.renderingControlUrl, '', 200),
    });
    seenSpeakerIds.add(id);
  }
  const speakerIds = new Set(speakers.map((s) => s.id));

  /* ---- 日程 ---- */
  const seenScheduleIds = new Set();
  const schedules = [];
  for (const rsch of Array.isArray(src.schedules) ? src.schedules : []) {
    if (!isPlainObject(rsch)) continue;
    const time = normalizeTime(rsch.time);
    if (!time) continue;
    let id = asString(rsch.id, '', 80);
    if (!id || seenScheduleIds.has(id)) id = newId('sched');
    seenScheduleIds.add(id);

    let days = Array.isArray(rsch.days)
      ? rsch.days
          .map((d) => (typeof d === 'number' ? d : Number(d)))
          .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
      : [];
    days = [...new Set(days)].sort((a, b) => a - b);
    if (!Array.isArray(rsch.days) || rsch.days.length === 0) days = [];

    const type = SCHEDULE_TYPES.includes(rsch.type) ? rsch.type : 'custom';
    let bellId = asString(rsch.bellId, '', 80);
    if (!bellIds.has(bellId)) bellId = TYPE_DEFAULT_BELL[type] && bellIds.has(TYPE_DEFAULT_BELL[type])
      ? TYPE_DEFAULT_BELL[type]
      : defaultBellId;

    let targets = Array.isArray(rsch.targets)
      ? [...new Set(rsch.targets.map((t) => asString(t, '', 80)).filter(Boolean))]
      : ['all'];
    if (targets.length === 0) targets = ['all'];
    targets = targets.filter((t) => t === 'all' || speakerIds.has(t));
    if (targets.length === 0) targets = ['all'];

    let scheduleFormal = normalizeScheduleFormal(rsch.formal);
    if (scheduleFormal?.bellId && !bellIds.has(scheduleFormal.bellId)) delete scheduleFormal.bellId;
    if (scheduleFormal && Object.keys(scheduleFormal).length === 0) scheduleFormal = undefined;

    schedules.push({
      id,
      name: asString(rsch.name, '未命名日程', 40) || '未命名日程',
      time,
      days,
      bellId,
      type,
      enabled: asBool(rsch.enabled, true),
      targets,
      volume: asNumberOrNull(rsch.volume, null, 0, 100),
      remark: asString(rsch.remark, '', 120),
      formal: scheduleFormal,
    });
  }

  /* ---- 日历 ---- */
  const rc = isPlainObject(src.calendar) ? src.calendar : {};
  const overrides = [];
  const seenDates = new Set();
  for (const rov of Array.isArray(rc.overrides) ? rc.overrides : []) {
    if (!isPlainObject(rov)) continue;
    const date = asString(rov.date, '', 10);
    if (!isValidDateKey(date) || seenDates.has(date)) continue;
    seenDates.add(date);
    const kind = ['holiday', 'workday', 'custom'].includes(rov.kind) ? rov.kind : 'custom';
    const skip = Array.isArray(rov.skip)
      ? [...new Set(rov.skip.map((s) => asString(s, '', 80)).filter(Boolean))].filter((id) => seenScheduleIds.has(id))
      : [];
    const extra = [];
    for (const rex of Array.isArray(rov.extra) ? rov.extra : []) {
      if (!isPlainObject(rex)) continue;
      const time = normalizeTime(rex.time);
      if (!time) continue;
      let bellId = asString(rex.bellId, '', 80);
      if (!bellIds.has(bellId)) bellId = defaultBellId;
      let targets = Array.isArray(rex.targets)
        ? [...new Set(rex.targets.map((t) => asString(t, '', 80)).filter(Boolean))]
        : ['all'];
      targets = targets.filter((t) => t === 'all' || speakerIds.has(t));
      if (targets.length === 0) targets = ['all'];
      extra.push({
        time,
        bellId,
        name: asString(rex.name, `临时铃声 ${time}`, 40) || `临时铃声 ${time}`,
        volume: asNumberOrNull(rex.volume, null, 0, 100),
        targets,
      });
    }
    overrides.push({
      date,
      kind,
      name: asString(rov.name, '', 40),
      skip,
      extra,
    });
  }
  overrides.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const calendar = {
    termStart: isValidDateKey(rc.termStart) ? rc.termStart : '',
    termEnd: isValidDateKey(rc.termEnd) ? rc.termEnd : '',
    overrides,
  };

  /* ---- 日志 ---- */
  const logs = [];
  for (const rlog of Array.isArray(src.logs) ? src.logs : []) {
    if (!isPlainObject(rlog)) continue;
    logs.push({
      id: asString(rlog.id, '', 80) || newId('log'),
      at: asString(rlog.at, '', 40) || new Date().toISOString(),
      level: ['info', 'warn', 'error'].includes(rlog.level) ? rlog.level : 'info',
      type: asString(rlog.type, 'system', 20) || 'system',
      title: asString(rlog.title, '', 120),
      detail: asString(rlog.detail, '', 300),
      result: ['ok', 'fail', 'skip', 'warn'].includes(rlog.result) ? rlog.result : 'ok',
      scheduleId: asString(rlog.scheduleId, '', 80),
      bellId: asString(rlog.bellId, '', 80),
      speakerIds: Array.isArray(rlog.speakerIds)
        ? rlog.speakerIds.map((s) => asString(s, '', 80)).filter((s) => speakerIds.has(s))
        : [],
      source: asString(rlog.source, '', 20),
    });
    if (logs.length >= 500) break;
  }

  /* ---- 运行期（易失字段启动时清空） ---- */
  const rr = isPlainObject(src.runtime) ? src.runtime : {};
  const fired = {};
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate(),
  ).padStart(2, '0')}`;
  if (isPlainObject(rr.fired)) {
    const keys = Object.keys(rr.fired)
      .filter((k) => isValidDateKey(k) && k <= todayKey)
      .sort()
      .slice(-10);
    for (const k of keys) {
      const v = rr.fired[k];
      if (Array.isArray(v)) {
        fired[k] = [...new Set(v.filter((x) => typeof x === 'string').map((x) => x.slice(0, 120)))];
      }
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    version: asInt(src.version, 1, 1, Number.MAX_SAFE_INTEGER),
    updatedAt: asString(src.updatedAt, '', 40) || new Date().toISOString(),
    settings,
    bells,
    speakers,
    schedules: sortSchedules(schedules),
    calendar,
    logs,
    runtime: {
      fired,
      playing: keepEphemeral && isPlainObject(rr.playing) ? rr.playing : null,
      speakersStatus: keepEphemeral && isPlainObject(rr.speakersStatus) ? rr.speakersStatus : {},
      lastTickAt: keepEphemeral && typeof rr.lastTickAt === 'string' ? rr.lastTickAt : '',
    },
  };
}

/**
 * 从内置铃声目录创建/修复状态
 * @param {any} raw
 */
export function normalizeWithCatalog(raw) {
  const { bells } = loadBellCatalog();
  return normalizeState(raw, bells);
}

/**
 * 增加版本号与更新时间（用于写操作后）
 * @param {object} state
 * @returns {object} 同一对象
 */
export function touchState(state) {
  state.version = (Number.isFinite(state.version) ? state.version : 0) + 1;
  state.updatedAt = new Date().toISOString();
  return state;
}

/**
 * 生成下发给前端的状态（去掉密钥类字段）
 * - 去掉 settings.pinHash，追加 settings.pinEnabled
 * - 去掉服务端内部 runtime（响应中单独给出）
 * @param {object} state
 */
export function toClientState(state) {
  const { runtime, ...rest } = state;
  return {
    ...rest,
    settings: {
      ...state.settings,
      pinHash: undefined,
      pinEnabled: Boolean(state.settings.pinHash),
    },
  };
}

/* ------------------------------------------------------------------ */
/* 作息模板                                                            */
/* ------------------------------------------------------------------ */

/**
 * 模板行：time + name + type（铃声按类型自动匹配）
 * 老师可一键生成后自行微调。
 */
export const SCHEDULE_TEMPLATES = {
  primary: {
    label: '小学',
    desc: '含早读、大课间与午休，共 18 个时间点',
    rows: [
      { time: '07:50', name: '到校早读', type: 'pre' },
      { time: '08:10', name: '第一节上课', type: 'class' },
      { time: '08:50', name: '第一节下课', type: 'break' },
      { time: '09:00', name: '第二节上课', type: 'class' },
      { time: '09:40', name: '第二节下课', type: 'break' },
      { time: '10:00', name: '大课间活动', type: 'activity' },
      { time: '10:20', name: '第三节上课', type: 'class' },
      { time: '11:00', name: '第三节下课', type: 'break' },
      { time: '11:10', name: '第四节上课', type: 'class' },
      { time: '11:50', name: '午餐', type: 'lunch' },
      { time: '12:30', name: '午休开始', type: 'lunch' },
      { time: '13:40', name: '午休结束', type: 'notice' },
      { time: '13:50', name: '第五节上课', type: 'class' },
      { time: '14:30', name: '第五节下课', type: 'break' },
      { time: '14:40', name: '第六节上课', type: 'class' },
      { time: '15:20', name: '第六节下课', type: 'break' },
      { time: '15:30', name: '第七节上课', type: 'class' },
      { time: '16:10', name: '放学', type: 'dismiss' },
    ],
  },
  middle: {
    label: '初中',
    desc: '早起、早读、课间操、午休、晚间放学，共 22 个时间点',
    rows: [
      { time: '06:40', name: '起床', type: 'notice' },
      { time: '07:20', name: '早读', type: 'pre' },
      { time: '07:50', name: '上课预备', type: 'pre' },
      { time: '08:00', name: '第一节上课', type: 'class' },
      { time: '08:45', name: '第一节下课', type: 'break' },
      { time: '08:55', name: '第二节上课', type: 'class' },
      { time: '09:40', name: '第二节下课', type: 'break' },
      { time: '10:00', name: '课间操', type: 'activity' },
      { time: '10:20', name: '第三节上课', type: 'class' },
      { time: '11:05', name: '第三节下课', type: 'break' },
      { time: '11:15', name: '第四节上课', type: 'class' },
      { time: '12:00', name: '午餐', type: 'lunch' },
      { time: '12:40', name: '午休开始', type: 'lunch' },
      { time: '13:40', name: '午休结束', type: 'notice' },
      { time: '14:00', name: '第五节上课', type: 'class' },
      { time: '14:45', name: '第五节下课', type: 'break' },
      { time: '14:55', name: '第六节上课', type: 'class' },
      { time: '15:40', name: '第六节下课', type: 'break' },
      { time: '15:50', name: '第七节上课', type: 'class' },
      { time: '16:35', name: '第七节下课', type: 'break' },
      { time: '16:50', name: '课外活动', type: 'activity' },
      { time: '17:30', name: '放学', type: 'dismiss' },
    ],
  },
  high: {
    label: '高中',
    desc: '含三节晚自习与熄灯，共 29 个时间点',
    rows: [
      { time: '06:30', name: '起床', type: 'notice' },
      { time: '07:00', name: '早读', type: 'pre' },
      { time: '07:40', name: '上课预备', type: 'pre' },
      { time: '07:50', name: '第一节上课', type: 'class' },
      { time: '08:35', name: '第一节下课', type: 'break' },
      { time: '08:45', name: '第二节上课', type: 'class' },
      { time: '09:30', name: '第二节下课', type: 'break' },
      { time: '09:50', name: '课间操', type: 'activity' },
      { time: '10:10', name: '第三节上课', type: 'class' },
      { time: '10:55', name: '第三节下课', type: 'break' },
      { time: '11:05', name: '第四节上课', type: 'class' },
      { time: '11:50', name: '午餐', type: 'lunch' },
      { time: '12:40', name: '午休开始', type: 'lunch' },
      { time: '13:40', name: '午休结束', type: 'notice' },
      { time: '13:50', name: '第五节上课', type: 'class' },
      { time: '14:35', name: '第五节下课', type: 'break' },
      { time: '14:45', name: '第六节上课', type: 'class' },
      { time: '15:30', name: '第六节下课', type: 'break' },
      { time: '15:40', name: '第七节上课', type: 'class' },
      { time: '16:25', name: '第七节下课', type: 'break' },
      { time: '16:40', name: '课外活动', type: 'activity' },
      { time: '17:30', name: '放学', type: 'dismiss' },
      { time: '18:40', name: '晚自习一', type: 'pre' },
      { time: '19:30', name: '晚自习课间', type: 'break' },
      { time: '19:40', name: '晚自习二', type: 'pre' },
      { time: '20:30', name: '晚自习课间', type: 'break' },
      { time: '20:40', name: '晚自习三', type: 'pre' },
      { time: '21:30', name: '晚自习结束', type: 'dismiss' },
      { time: '22:00', name: '熄灯', type: 'notice' },
    ],
  },
};

/**
 * 由模板生成日程数组（不落库，api 层调用）
 * @param {'primary'|'middle'|'high'} key
 * @param {object[]} bells
 */
export function buildTemplateSchedules(key, bells = null) {
  const tpl = SCHEDULE_TEMPLATES[key];
  if (!tpl) return [];
  const bellList = Array.isArray(bells) && bells.length ? bells : BUILTIN_BELLS.map((b) => builtinBellToStateSafe(b));
  const hasBell = (id) => bellList.some((b) => b.id === id);
  return tpl.rows.map((row, idx) => {
    const type = row.type;
    let bellId = TYPE_DEFAULT_BELL[type] || 'builtin-notice';
    if (!hasBell(bellId)) bellId = bellList[0]?.id || '';
    return {
      id: newId('sched'),
      name: row.name,
      time: row.time,
      days: [1, 2, 3, 4, 5],
      bellId,
      type,
      enabled: true,
      targets: ['all'],
      volume: null,
      remark: `模板：${tpl.label}（第 ${idx + 1} 条）`,
    };
  });
}
