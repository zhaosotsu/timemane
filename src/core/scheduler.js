/**
 * 调度核心（纯函数）：日历/调休 → 当日计划 → 到点判定 → 下次打铃。
 * 全部使用服务器本地时间（Asia/Shanghai），不依赖外部时区库。
 */
import { WEEKDAY_LABELS, TYPE_LABELS } from './state.js';

/** 到点判定的宽限秒数（服务器卡顿/重启后补播） */
export const GRACE_SECONDS = 90;

/** 向前查找的天数上限 */
export const LOOKAHEAD_DAYS = 62;

export function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地日期 → YYYY-MM-DD */
export function dateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** ISO 星期：周一=1 … 周日=7 */
export function weekdayOf(date = new Date()) {
  const wd = date.getDay(); // 周日=0
  return wd === 0 ? 7 : wd;
}

/** "HH:MM" → 当天分钟数；非法返回 null（输入允许 HH:M，输出一律补零） */
export function parseTimeToMinutes(time) {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(time || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/** 分钟数 → "HH:MM" */
export function minutesToTime(minutes) {
  const m = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutes)));
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** 平移某个 "HH:MM"；越界返回 null（调用方负责丢弃并提示） */
export function shiftTime(time, deltaMinutes) {
  const base = parseTimeToMinutes(time);
  if (base === null || !Number.isFinite(deltaMinutes)) return null;
  const next = base + Math.round(deltaMinutes);
  if (next < 0 || next > 24 * 60 - 1) return null;
  return minutesToTime(next);
}

/** 当天已过秒数 */
export function secondsOfDay(date) {
  return date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds();
}

/** 用本地年月日 + 分钟数构造 Date */
export function dateFromMinutes(day, minutes) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60, 0, 0);
}

function addDays(day, n) {
  const d = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  d.setDate(d.getDate() + n);
  return d;
}

/** 找到某天的调休覆盖记录 */
export function getOverride(state, dk) {
  const overrides = state?.calendar?.overrides;
  if (!Array.isArray(overrides)) return null;
  return overrides.find((o) => o && o.date === dk) || null;
}

/**
 * 判断某天的作息类型。
 *
 * v1.11 起「每天响铃」：默认所有日期都按日程执行，不再因为周末/学期起止自动静音；
 * 唯一的例外是「停铃日」（calendar.overrides 里 kind=holiday 的日期）——这一天不响铃。
 * @returns {{ date:string, weekday:number, weekdayLabel:string, dayType:'school'|'holiday', override:object|null, notes:string[] }}
 */
export function effectiveDay(state, date = new Date()) {
  const dk = dateKey(date);
  const weekday = weekdayOf(date);
  const override = getOverride(state, dk);
  const notes = [];

  const muted = Boolean(override && override.kind === 'holiday');
  const dayType = muted ? 'holiday' : 'school';
  if (muted) {
    notes.push(override?.name ? `停铃日：${override.name}` : '停铃日，不执行铃声');
  } else if (override && ((override.skip && override.skip.length) || (override.extra && override.extra.length))) {
    notes.push('今日有临时调整');
  }

  return { date: dk, weekday, weekdayLabel: WEEKDAY_LABELS[weekday], dayType, override, notes };
}

function bellNameOf(state, bellId) {
  const bell = (state?.bells || []).find((b) => b.id === bellId);
  return bell ? bell.name : '（铃声缺失）';
}

/** 正式铃的展示名：把「第一节上课」改成「第一节正式铃」 */
function formalNameOf(name) {
  const base = String(name || '').trim();
  if (!base) return '正式铃';
  if (base.endsWith('上课')) return `${base.slice(0, -2)}正式铃`;
  if (base.endsWith('正式铃')) return base;
  return `${base}正式铃`;
}

/**
 * 某天要匹配的星期集合。
 * v1.11 起每天都会按日程的 days 执行，不再有「调休上班按工作日课表」的特殊匹配。
 */
function matchWeekdaysFor(eff) {
  return [eff.weekday];
}

function scheduleMatchesDay(schedule, matchDays) {
  if (!schedule) return false;
  if (!Array.isArray(schedule.days) || schedule.days.length === 0) return true; // 空 = 每天
  return schedule.days.some((d) => matchDays.includes(d));
}

/**
 * 构造某天的完整计划（含调休跳过的说明）
 * @returns {{ date:string, weekday:number, weekdayLabel:string, dayType:string, notes:string[],
 *            items:object[], override:object|null }}
 */
export function buildDayPlan(state, date = new Date()) {
  const eff = effectiveDay(state, date);
  const firedSet = new Set(
    (state?.runtime?.fired?.[eff.date] || []).filter((k) => typeof k === 'string'),
  );
  const items = [];
  const skipSet = new Set(Array.isArray(eff.override?.skip) ? eff.override.skip : []);

  const runRegular = eff.dayType !== 'holiday';
  const matchDays = matchWeekdaysFor(eff);
  if (runRegular) {
    for (const schedule of state?.schedules || []) {
      if (!scheduleMatchesDay(schedule, matchDays)) continue;
      if (skipSet.has(schedule.id)) continue;
      const minutes = parseTimeToMinutes(schedule.time);
      if (minutes === null) continue;
      const key = `schedule:${schedule.id}`;
      items.push({
        key,
        source: 'schedule',
        scheduleId: schedule.id,
        time: schedule.time,
        minutes,
        name: schedule.name,
        bellId: schedule.bellId,
        bellName: bellNameOf(state, schedule.bellId),
        type: schedule.type,
        typeLabel: TYPE_LABELS[schedule.type] || '自定义',
        targets: schedule.targets?.length ? schedule.targets : ['all'],
        volume: schedule.volume ?? null,
        enabled: schedule.enabled !== false,
        fired: firedSet.has(key),
        remark: schedule.remark || '',
        scheduleFormal: schedule.formal || null,
      });
    }
  }

  // 调休附加的临时铃声（假日也可执行）
  const extras = Array.isArray(eff.override?.extra) ? eff.override.extra : [];
  extras.forEach((extra, index) => {
    const minutes = parseTimeToMinutes(extra.time);
    if (minutes === null) return;
    const key = `override:${eff.date}:${index}`;
    items.push({
      key,
      source: 'override',
      scheduleId: null,
      time: extra.time,
      minutes,
      name: extra.name || `临时铃声 ${extra.time}`,
      bellId: extra.bellId,
      bellName: bellNameOf(state, extra.bellId),
      type: 'custom',
      typeLabel: '临时',
      targets: extra.targets?.length ? extra.targets : ['all'],
      volume: extra.volume ?? null,
      enabled: true,
      fired: firedSet.has(key),
      remark: eff.override?.name || '',
    });
  });

  /* ---- 正式铃：每条「上课」日程响后 offsetMinutes 分钟再自动响一次 ---- */
  const formalCfg = state?.settings?.formalBell || {};
  const formalEnabled = formalCfg.enabled !== false;
  const formalOffset = Number.isFinite(Number(formalCfg.offsetMinutes))
    ? Math.max(1, Math.min(15, Math.round(Number(formalCfg.offsetMinutes))))
    : 2;
  const formalBellId = typeof formalCfg.bellId === 'string' && formalCfg.bellId ? formalCfg.bellId : 'builtin-formal';
  const formalSkipped = [];
  const formalItems = [];
  if (formalEnabled) {
    // 已被占用的时刻：避免正式铃和别的日程撞在同一分钟（会同时响、听不清）
    const occupied = new Set(items.filter((it) => it.enabled).map((it) => it.minutes));
    const takenByFormal = new Set();
    for (const item of items) {
      if (item.source !== 'schedule' || item.type !== 'class' || !item.enabled) continue;
      const scheduleFormal = item.scheduleFormal || null;
      if (scheduleFormal && scheduleFormal.enabled === false) {
        formalSkipped.push({ scheduleId: item.scheduleId, name: item.name, reason: '该日程已单独关闭正式铃' });
        continue;
      }
      const offsetOverride = Number(scheduleFormal?.offsetMinutes);
      const offset = Number.isFinite(offsetOverride)
        ? Math.max(1, Math.min(15, Math.round(offsetOverride)))
        : formalOffset;
      const bellIdOverride = typeof scheduleFormal?.bellId === 'string' && scheduleFormal.bellId
        ? scheduleFormal.bellId
        : formalBellId;
      const volumeOverride = Number(scheduleFormal?.volume);
      const volume = Number.isFinite(volumeOverride)
        ? Math.max(0, Math.min(100, Math.round(volumeOverride)))
        : (formalCfg.volume === null || formalCfg.volume === undefined ? item.volume : formalCfg.volume);
      const targetMinutes = item.minutes + offset;
      if (targetMinutes > 24 * 60 - 1) {
        formalSkipped.push({ scheduleId: item.scheduleId, name: item.name, reason: '加上偏移后超出当天时间范围' });
        continue;
      }
      if (occupied.has(targetMinutes)) {
        formalSkipped.push({ scheduleId: item.scheduleId, name: item.name, time: minutesToTime(targetMinutes), reason: '与其它日程时间相同' });
        continue;
      }
      if (takenByFormal.has(targetMinutes)) {
        formalSkipped.push({ scheduleId: item.scheduleId, name: item.name, time: minutesToTime(targetMinutes), reason: '与另一条正式铃时间相同' });
        continue;
      }
      takenByFormal.add(targetMinutes);
      formalItems.push({
        key: `formal:${item.scheduleId}`,
        source: 'formal',
        scheduleId: item.scheduleId,
        parentKey: item.key,
        time: minutesToTime(targetMinutes),
        minutes: targetMinutes,
        name: formalNameOf(item.name),
        bellId: bellIdOverride,
        bellName: bellNameOf(state, bellIdOverride),
        type: 'formal',
        typeLabel: TYPE_LABELS.formal,
        targets: item.targets,
        volume,
        enabled: true,
        fired: firedSet.has(`formal:${item.scheduleId}`),
        remark: item.remark,
        derived: true,
      });
    }
  }
  const formalInfo = {
    enabled: formalEnabled,
    offsetMinutes: formalOffset,
    bellId: formalBellId,
    count: formalItems.length,
    skipped: formalSkipped,
  };
  items.push(...formalItems);

  items.sort((a, b) => (a.minutes - b.minutes) || a.name.localeCompare(b.name, 'zh-CN'));

  return {
    date: eff.date,
    weekday: eff.weekday,
    weekdayLabel: eff.weekdayLabel,
    dayType: eff.dayType,
    notes: eff.notes,
    override: eff.override,
    items,
    formal: formalInfo,
  };
}

/** 今日计划（前端时间轴使用，含当前分钟） */
export function todayPlan(state, now = new Date()) {
  const plan = buildDayPlan(state, now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  return {
    ...plan,
    nowMinutes,
    now: now.toISOString(),
    firedCount: plan.items.filter((i) => i.fired).length,
    totalEnabled: plan.items.filter((i) => i.enabled).length,
  };
}

/** 该条是否当天已触发过 */
export function isFired(state, dk, key) {
  const list = state?.runtime?.fired?.[dk];
  return Array.isArray(list) && list.includes(key);
}

/** 标记已触发并清理过期记录（原地修改 state.runtime） */
export function markFired(state, dk, key) {
  if (!state.runtime) state.runtime = { fired: {}, playing: null, speakersStatus: {}, lastTickAt: '' };
  if (!state.runtime.fired) state.runtime.fired = {};
  const list = Array.isArray(state.runtime.fired[dk]) ? state.runtime.fired[dk] : [];
  if (!list.includes(key)) list.push(key);
  state.runtime.fired[dk] = list;
  pruneFired(state, dk);
  return list;
}

/** 只保留最近 14 天的触发记录 */
export function pruneFired(state, todayDk = dateKey()) {
  const fired = state?.runtime?.fired;
  if (!fired || typeof fired !== 'object') return;
  const today = new Date(`${todayDk}T00:00:00`);
  const minKey = dateKey(addDays(today, -14));
  for (const key of Object.keys(fired)) {
    if (key < minKey || key > todayDk) delete fired[key];
  }
}

/**
 * 到点判定：当前时刻（含 90 秒宽限）应当触发、且今天未触发的条目。
 * 不修改 state；调用方负责标记与执行。
 * @returns {object[]} dayPlan item 列表（带 date 字段）
 */
export function dueItems(state, now = new Date()) {
  const plan = buildDayPlan(state, now);
  const secs = secondsOfDay(now);
  const due = [];
  for (const item of plan.items) {
    if (!item.enabled || item.fired) continue;
    const targetSec = item.minutes * 60;
    const diff = secs - targetSec;
    if (diff >= 0 && diff <= GRACE_SECONDS) {
      due.push({ ...item, date: plan.date, late: diff >= 60 });
    }
  }
  return due;
}

/**
 * 未来若干条铃声（供倒计时），跨天查找最多 62 天。
 * @returns {object[]}
 */
export function nextOccurrences(state, now = new Date(), limit = 20) {
  const out = [];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const nowMs = now.getTime();
  for (let offset = 0; offset < LOOKAHEAD_DAYS && out.length < limit; offset += 1) {
    const day = addDays(today, offset);
    const plan = buildDayPlan(state, day);
    for (const item of plan.items) {
      if (!item.enabled || item.fired) continue;
      const at = dateFromMinutes(day, item.minutes);
      const atMs = at.getTime();
      if (atMs <= nowMs && offset === 0) continue; // 今天已过去（到点补播由 dueItems 负责）
      if (offset === 0 && atMs - nowMs > 24 * 3600 * 1000) continue;
      out.push({
        key: item.key,
        source: item.source,
        scheduleId: item.scheduleId,
        name: item.name,
        time: item.time,
        date: plan.date,
        at: at.toISOString(),
        atMs,
        inMs: atMs - nowMs,
        bellId: item.bellId,
        bellName: item.bellName,
        type: item.type,
        typeLabel: item.typeLabel,
        targets: item.targets,
        volume: item.volume,
        weekdayLabel: plan.weekdayLabel,
        dayType: plan.dayType,
      });
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** 下一条铃声（可能为 null） */
export function nextOccurrence(state, now = new Date()) {
  return nextOccurrences(state, now, 1)[0] || null;
}
