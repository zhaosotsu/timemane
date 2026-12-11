/**
 * 状态模型辅助函数（只读派生，不修改 state）
 * 契约 §5/§6：客户端不计算日历，优先使用服务端 runtime.dayPlan / runtime.next；
 * 仅在服务端未提供时做兜底估算（marked estimated），用于界面不空白。
 */

import {
  dateKey,
  hmToMinutes,
  isoWeekday,
  parseDateKey,
  WEEKDAY_CN,
} from './util.js';

/** 查找铃声 */
export function findBell(state, bellId) {
  return (state?.bells || []).find((b) => b.id === bellId) || null;
}

export function bellLabel(state, bellId) {
  const bell = findBell(state, bellId);
  return bell ? bell.name : bellId || '未知铃声';
}

/** 铃声可播放 URL（音频接口无需 token） */
export function bellAudioUrl(bell, preferMp3 = true) {
  if (!bell) return '';
  if (bell.kind === 'builtin') {
    if (preferMp3 && bell.mp3) return `/audio/builtin/${encodeURIComponent(bell.mp3)}`;
    if (bell.wav) return `/audio/builtin/${encodeURIComponent(bell.wav)}`;
    if (bell.mp3) return `/audio/builtin/${encodeURIComponent(bell.mp3)}`;
    return '';
  }
  if (bell.file) return `/audio/upload/${encodeURIComponent(bell.file)}`;
  return '';
}

export function findSpeaker(state, speakerId) {
  return (state?.speakers || []).find((s) => s.id === speakerId) || null;
}

export function speakerLabel(state, speakerId) {
  const speaker = findSpeaker(state, speakerId);
  return speaker ? speaker.name : speakerId ? String(speakerId) : '未知音箱';
}

/** 目标 -> 展示文案数组（空 / ["all"] 表示全部音箱） */
export function targetLabels(state, targets) {
  if (!Array.isArray(targets) || targets.length === 0 || targets.includes('all')) {
    return ['全部音箱'];
  }
  return targets.map((id) => speakerLabel(state, id)).filter(Boolean);
}

export function enabledSpeakers(state) {
  return (state?.speakers || []).filter((s) => s.enabled !== false);
}

/** 服务端 runtime 中某音箱状态（兼容 runtime.speakers 与 runtime.speakersStatus 两种键名） */
export function speakerStatus(runtime, speakerId) {
  return runtime?.speakers?.[speakerId] || runtime?.speakersStatus?.[speakerId] || null;
}

/** 在线中控台设备列表（契约 §8：runtime.clients，兼容 clientId / id 字段） */
export function runtimeClients(runtime) {
  const list = runtime?.clients;
  if (Array.isArray(list)) return list;
  if (list && typeof list === 'object') return Object.values(list);
  return [];
}

export function clientKey(client) {
  return client?.clientId || client?.id || '';
}

/** 运行期 play 目标展示 */
export function playingTargetLabels(state, playing) {
  if (!playing) return [];
  if (Array.isArray(playing.targets) && playing.targets.length) {
    return targetLabels(state, playing.targets);
  }
  return ['全部音箱'];
}

/**
 * 今日计划（今日时间轴数据）
 * 优先 runtime.dayPlan；若后端未提供，则按契约 §5.2 做兜底估算。
 * @returns {{date:string, dayType:string, notes:string[], items:Array, estimated:boolean}}
 */
export function getDayPlan(state, runtime) {
  const now = new Date();
  const today = dateKey(now);
  // 服务端实际下发结构：runtime.today = { date, weekdayLabel, dayType, notes, override, items }
  const plan = runtime?.today || runtime?.dayPlan;
  if (plan && Array.isArray(plan.items)) {
    const date = plan.date || today;
    return {
      date,
      weekdayLabel: plan.weekdayLabel || '',
      dayType: plan.dayType || 'school',
      notes: normalizeNotes(plan.notes),
      override: plan.override || null,
      items: plan.items.map((item, index) => normalizePlanItem(state, item, index, date)),
      estimated: false,
    };
  }
  return estimateDayPlan(state, today);
}

function normalizeNotes(notes) {
  if (!notes) return [];
  if (Array.isArray(notes)) return notes.map((n) => (typeof n === 'string' ? n : String(n?.text ?? n?.name ?? ''))).filter(Boolean);
  if (typeof notes === 'string') return [notes];
  if (typeof notes === 'object') return [String(notes.text ?? notes.name ?? '')].filter(Boolean);
  return [];
}

function normalizePlanItem(state, item, index, dateISO) {
  const scheduleId = item.scheduleId || item.schedule || (typeof item.key === 'string' && item.key.startsWith('schedule:') ? item.key.slice(9) : null);
  const overrideIndex = item.overrideIndex ?? (typeof item.key === 'string' ? parseOverrideIndex(item.key) : null);
  const schedule = scheduleId ? (state?.schedules || []).find((s) => s.id === scheduleId) : null;
  const bellId = item.bellId || schedule?.bellId || '';
  const time = String(item.time || item.at || schedule?.time || '').slice(0, 5);
  return {
    key: item.key || (scheduleId ? `schedule:${scheduleId}` : overrideIndex != null ? `override:${dateISO}:${overrideIndex}` : `item:${index}`),
    index,
    time,
    minutes: Number.isFinite(item.minutes) ? item.minutes : hmToMinutes(time),
    name: item.name || schedule?.name || bellLabel(state, bellId),
    bellId,
    bellName: item.bellName || bellLabel(state, bellId),
    scheduleId,
    type: item.type || schedule?.type || 'custom',
    typeLabel: item.typeLabel || '',
    targets: item.targets || schedule?.targets || ['all'],
    volume: item.volume ?? schedule?.volume ?? null,
    remark: item.remark || schedule?.remark || '',
    enabled: item.enabled !== false,
    fired: Boolean(item.fired),
    result: item.result || '',
    source: item.source || (scheduleId ? 'schedule' : 'extra'),
    estimated: false,
  };
}

function parseOverrideIndex(key) {
  const m = /^override:(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(key);
  return m ? Number(m[2]) : null;
}

/** 后端未提供 dayPlan 时的兜底估算（周末/调休/假日/自定义覆盖） */
function estimateDayPlan(state, dateISO) {
  const date = parseDateKey(dateISO);
  const dow = date ? isoWeekday(date) : isoWeekday();
  const overrides = state?.calendar?.overrides || [];
  const override = overrides.find((o) => o.date === dateISO) || null;
  const notes = [];
  let dayType = dow >= 6 ? 'weekend' : 'school';
  let skipIds = new Set();
  const extraItems = [];

  if (override) {
    dayType = override.kind || 'custom';
    if (override.name) notes.push(override.name);
    skipIds = new Set(override.skip || []);
    (override.extra || []).forEach((extra, index) => {
      extraItems.push({
        key: `override:${dateISO}:${index}`,
        index,
        time: String(extra.time || ''),
        minutes: hmToMinutes(extra.time),
        name: extra.name || bellLabel(state, extra.bellId),
        bellId: extra.bellId || '',
        bellName: bellLabel(state, extra.bellId),
        scheduleId: null,
        type: 'custom',
        typeLabel: '自定义',
        targets: extra.targets || ['all'],
        volume: extra.volume ?? null,
        remark: '',
        enabled: true,
        fired: false,
        result: '',
        source: 'extra',
        estimated: true,
      });
    });
    if (override.kind === 'holiday') {
      dayType = 'holiday';
      if (!override.name) notes.push('假日');
      return { date: dateISO, dayType, notes, items: sortItems(extraItems), estimated: true };
    }
  }

  // 常规作息（周一至周五；调休工作日即使周末也执行）
  const isWorkday = dayType === 'school' || dayType === 'workday';
  const items = [];
  if (isWorkday) {
    for (const schedule of state?.schedules || []) {
      if (!schedule.enabled) continue;
      const days = Array.isArray(schedule.days) ? schedule.days : [];
      if (days.length && !days.includes(dow)) continue;
      if (skipIds.has(schedule.id)) continue;
      items.push(normalizePlanItem(state, {
        key: `schedule:${schedule.id}`,
        time: schedule.time,
        name: schedule.name,
        bellId: schedule.bellId,
        scheduleId: schedule.id,
        type: schedule.type,
        targets: schedule.targets,
        volume: schedule.volume,
        remark: schedule.remark,
      }, items.length, dateISO));
    }
  } else if (dayType === 'weekend') {
    notes.push('周末不执行常规铃声');
  }
  for (const extra of extraItems) items.push(extra);
  return { date: dateISO, dayType, notes, items: sortItems(items), estimated: true };
}

function sortItems(items) {
  return items.sort((a, b) => (hmToMinutes(a.time) ?? 9999) - (hmToMinutes(b.time) ?? 9999));
}

/** 计划条目触发时间（毫秒）；无法确定返回 NaN */
export function planItemAt(item, dateISO) {
  if (!item) return NaN;
  if (typeof item.atMs === 'number') return item.atMs;
  if (item.at) {
    const parsed = Date.parse(item.at);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (typeof item.at === 'number') return item.at;
  const date = item.date || dateISO;
  const hm = item.time || (/^\d{1,2}:\d{2}$/.test(String(item.at || '')) ? item.at : '');
  if (!date || !hm) return NaN;
  const parsed = new Date(`${date}T${hm}:00`).getTime();
  return Number.isNaN(parsed) ? NaN : parsed;
}

/** runtime.next 条目标准化 */
export function normalizeNext(state, runtime) {
  const list = Array.isArray(runtime?.next) ? runtime.next : [];
  const today = dateKey(new Date());
  return list.map((item, index) => {
    const date = item.date || today;
    const time = String(item.time || item.at || '').slice(0, 5);
    const bellId = item.bellId || '';
    return {
      key: item.key || `next:${index}`,
      index,
      date,
      time,
      atMs: planItemAt({ ...item, date, time }, date),
      name: item.name || item.scheduleName || bellLabel(state, bellId),
      bellId,
      bellName: item.bellName || bellLabel(state, bellId),
      targets: item.targets || ['all'],
      source: item.source || (item.scheduleId ? 'schedule' : 'extra'),
      dayType: item.dayType || '',
    };
  }).filter((item) => !Number.isNaN(item.atMs));
}

/**
 * 今日条目状态：played / skipped / pending / missed
 * 依赖 runtime.fired（服务端已触发集合）与 logs（用于区分跳过/成功）
 */
export function planItemStatus(item, { dateISO, runtime, logs, nowMs }) {
  const at = planItemAt(item, dateISO);
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const firedKeys = runtime?.fired?.[dateISO] || [];
  const fired = Boolean(item.fired) || firedKeys.includes(item.key);
  if (fired) {
    if (item.result === 'skip') return 'skipped';
    if (item.result === 'fail') return 'failed';
    const log = findRelatedLog(logs, item, at);
    if (log && log.result === 'skip') return 'skipped';
    if (log && log.result === 'fail') return 'failed';
    return 'played';
  }
  if (Number.isNaN(at)) return 'pending';
  if (at + 2 * 60 * 1000 < now) return 'missed';
  return 'pending';
}

function findRelatedLog(logs, item, atMs) {
  if (!Array.isArray(logs) || Number.isNaN(atMs)) return null;
  const from = atMs - 60 * 1000;
  const to = atMs + 3 * 60 * 1000;
  return logs.find((log) => {
    const t = Date.parse(log.at);
    if (Number.isNaN(t) || t < from || t > to) return false;
    if (item.scheduleId && log.scheduleId) return log.scheduleId === item.scheduleId;
    return Boolean(item.bellId && log.bellId === item.bellId);
  }) || null;
}

/** 日历覆盖条目（按日期） */
export function overrideForDate(state, key) {
  return (state?.calendar?.overrides || []).find((o) => o.date === key) || null;
}

/** 覆盖类型 -> 中文 */
export const OVERRIDE_KIND_LABEL = {
  holiday: '假日',
  workday: '调休上班',
  custom: '自定义',
  // 派生类型：调度器在上课后自动生成的「正式铃」
  formal: '正式铃',
};

/** 日程类型 -> 中文 */
export const SCHEDULE_TYPE_LABEL = {
  class: '上课',
  break: '课间',
  pre: '预备',
  lunch: '午休',
  dismiss: '放学',
  activity: '活动',
  notice: '通知',
  emergency: '紧急',
  custom: '自定义',
  // 派生类型：调度器在上课后自动生成的「正式铃」
  formal: '正式铃',
};

/** 星期数组 -> 简短展示 */
export function scheduleDaysText(days) {
  if (!Array.isArray(days) || days.length === 0) return '每天';
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  return sorted.map((d) => WEEKDAY_CN[d - 1] || '').filter(Boolean).join('、');
}
