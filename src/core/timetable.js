/**
 * 作息表生成与校验（纯函数，无 IO）：
 * - 按「节次」参数一键生成整份作息（起床 → 早读 → 上午 → 午休 → 下午 → 晚自习 → 熄灯）
 * - 对现有作息表做体检（重复时间、铃声缺失、正式铃派生冲突等）
 * 供前端「一键生成作息」与「作息校验」面板复用，不依赖 store / 网络。
 */
import { minutesToTime, parseTimeToMinutes, shiftTime } from './scheduler.js';

/** 作息生成默认参数（老师生成后可自行微调；默认值与本校真实作息一致） */
export const TIMETABLE_DEFAULTS = {
  wakeTime: '06:30',
  readingStart: '07:00',
  readingMinutes: 40,
  includeReading: true,
  includePreFirst: false,
  preMinutes: 10,
  morningStart: '07:50',
  morningPeriods: 4,
  periodMinutes: 45,
  breakMinutes: 10,
  /** 第几节之后用「大课间」（0=关闭）；默认第二节下课后休息 40 分钟 */
  longBreakAfterPeriod: 2,
  longBreakMinutes: 40,
  activityEnabled: true,
  activityAt: '09:50',
  activityName: '课间操',
  includeLunch: false,
  lunchTime: '11:50',
  noonStart: '12:40',
  noonEnd: '13:40',
  afternoonStart: '13:50',
  afternoonPeriods: 3,
  afternoonActivityEnabled: true,
  afternoonActivityAt: '16:40',
  afternoonActivityName: '课外活动',
  dismissTime: '17:30',
  eveningEnabled: true,
  eveningStart: '18:40',
  eveningPeriods: 3,
  eveningPeriodMinutes: 50,
  eveningBreakMinutes: 10,
  lightsOut: '22:00',
  days: [1, 2, 3, 4, 5, 6, 7],
};

/** 配置里所有「HH:MM」时间字段 */
const TIME_KEYS = [
  'wakeTime',
  'readingStart',
  'morningStart',
  'activityAt',
  'lunchTime',
  'noonStart',
  'noonEnd',
  'afternoonStart',
  'afternoonActivityAt',
  'dismissTime',
  'eveningStart',
  'lightsOut',
];

/** 数值字段的合法范围（超出即 clamp） */
const NUMERIC_RANGES = {
  readingMinutes: [0, 90],
  morningPeriods: [0, 8],
  periodMinutes: [20, 90],
  breakMinutes: [0, 30],
  longBreakAfterPeriod: [0, 16],
  longBreakMinutes: [0, 120],
  afternoonPeriods: [0, 8],
  eveningPeriods: [0, 8],
  eveningPeriodMinutes: [20, 90],
  eveningBreakMinutes: [0, 30],
  preMinutes: [0, 30],
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 归一化单个时间：非法回退默认值，合法一律补零成 HH:MM */
function normalizeTimeValue(value, fallback) {
  const minutes = parseTimeToMinutes(value);
  return minutes === null ? fallback : minutesToTime(minutes);
}

/** 归一化生效的星期（1=周一 … 7=周日） */
function normalizeDays(value) {
  const list = Array.isArray(value)
    ? value.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
    : [];
  const days = [...new Set(list)].sort((a, b) => a - b);
  return days.length ? days : [...TIMETABLE_DEFAULTS.days];
}

/**
 * 合并默认值并清洗一份作息生成配置。
 * - HH:MM 非法 → 回退默认值（时间段保证存在）
 * - 数值越界 → clamp（节数 0..8、上课 20..90 分钟、课间 0..30 分钟、早读 0..90 分钟、
 *   大课间总长 0..120 分钟）；longBreakAfterPeriod=0 表示不使用大课间
 * @param {any} raw
 * @returns {object} 干净的配置对象（字段与 TIMETABLE_DEFAULTS 一致）
 */
export function normalizeTimetableConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const config = {};
  for (const [key, fallback] of Object.entries(TIMETABLE_DEFAULTS)) {
    if (key === 'days') {
      config.days = normalizeDays(src.days);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(NUMERIC_RANGES, key)) {
      const [min, max] = NUMERIC_RANGES[key];
      config[key] = clampInt(src[key], fallback, min, max);
      continue;
    }
    if (typeof fallback === 'boolean') {
      config[key] = typeof src[key] === 'boolean' ? src[key] : fallback;
      continue;
    }
    if (TIME_KEYS.includes(key)) {
      config[key] = normalizeTimeValue(src[key], fallback);
      continue;
    }
    // 其余字符串（如 activityName）：去掉首尾空白，空则回退默认值
    const text = typeof src[key] === 'string' ? src[key].trim().slice(0, 40) : '';
    config[key] = text || fallback;
  }
  return config;
}

/** 中文数字（1..10 → 一…十，11..99 继续扩展：十一、二十一） */
function toChineseNumber(n) {
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (!Number.isInteger(n) || n <= 0) return String(n);
  if (n < 10) return digits[n];
  if (n === 10) return '十';
  if (n < 20) return `十${digits[n % 10]}`;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${digits[tens]}十${ones ? digits[ones] : ''}`;
}

/** 校验用的时间读取（配置已归一化，正常不会返回 null） */
function minutesOf(time) {
  const minutes = parseTimeToMinutes(time);
  return minutes === null ? 0 : minutes;
}

/**
 * 按配置一键生成整份作息行。
 * 返回的行按时间升序，time 一律 HH:MM；warnings 用于前端提示老师微调。
 * @param {any} rawConfig 生成参数（缺省即 TIMETABLE_DEFAULTS）
 * @returns {{ config:object, rows:{time:string,name:string,type:string}[], warnings:string[],
 *            summary:{periods:number, firstTime:string|null, lastTime:string|null} }}
 */
export function generateTimetableRows(rawConfig) {
  const config = normalizeTimetableConfig(rawConfig);
  const rows = [];
  const warnings = [];
  /** 大课间窗口（[开始, 结束)），用于判断课间操是否落在长课间内 */
  const longBreakWindows = [];

  const addRow = (minutes, name, type) => {
    if (!Number.isFinite(minutes)) return null;
    const row = { time: minutesToTime(minutes), name, type };
    rows.push(row);
    return row;
  };
  /** 记录第 periodNo 节下课后的大课间窗口 */
  const pushLongBreakWindow = (periodNo, start) => {
    if (periodNo === config.longBreakAfterPeriod && config.longBreakMinutes > 0) {
      longBreakWindows.push({ start, end: start + config.longBreakMinutes });
    }
  };

  const periodMinutes = config.periodMinutes;
  const breakMinutes = config.breakMinutes;

  /* ---- 起床 ---- */
  addRow(minutesOf(config.wakeTime), '起床', 'notice');

  /* ---- 早读 ---- */
  const readingStart = minutesOf(config.readingStart);
  if (config.includeReading) {
    addRow(readingStart, '早读', 'pre');
    if (config.readingMinutes > 0) {
      addRow(readingStart + config.readingMinutes, '早读结束', 'break');
    }
  }

  /* ---- 上课预备（上午第一节课前） ---- */
  if (config.includePreFirst && config.preMinutes > 0) {
    const preTime = shiftTime(config.morningStart, -config.preMinutes);
    if (preTime) addRow(minutesOf(preTime), '上课预备', 'pre');
  }

  /* ---- 上午正课 ---- */
  const morningStart = minutesOf(config.morningStart);
  let cursor = morningStart;
  for (let i = 1; i <= config.morningPeriods; i += 1) {
    addRow(cursor, `第${toChineseNumber(i)}节上课`, 'class');
    const end = cursor + periodMinutes;
    addRow(end, `第${toChineseNumber(i)}节下课`, 'break');
    pushLongBreakWindow(i, end);
    // 大课间之后的下一节课用 longBreakMinutes 作为间隔，其余用普通课间
    cursor = end + (i === config.longBreakAfterPeriod ? config.longBreakMinutes : breakMinutes);
  }

  /* ---- 课间操 ---- */
  if (config.activityEnabled) {
    addRow(minutesOf(config.activityAt), config.activityName, 'activity');
  }

  /* ---- 午餐 / 午休（默认不生成午餐，避免与最后一节下课撞同一分钟） ---- */
  if (config.includeLunch) {
    addRow(minutesOf(config.lunchTime), '午餐', 'lunch');
  }
  addRow(minutesOf(config.noonStart), '午休开始', 'lunch');
  addRow(minutesOf(config.noonEnd), '午休结束', 'notice');

  /* ---- 下午正课（节次接着上午编号） ---- */
  let lastDayEnd = null; // 白天最后一节下课时间（分钟）
  let afternoonCursor = minutesOf(config.afternoonStart);
  for (let i = 1; i <= config.afternoonPeriods; i += 1) {
    const periodNo = config.morningPeriods + i;
    addRow(afternoonCursor, `第${toChineseNumber(periodNo)}节上课`, 'class');
    const end = afternoonCursor + periodMinutes;
    lastDayEnd = end;
    if (i < config.afternoonPeriods) {
      addRow(end, `第${toChineseNumber(periodNo)}节下课`, 'break');
    }
    pushLongBreakWindow(periodNo, end);
    afternoonCursor = end + (periodNo === config.longBreakAfterPeriod ? config.longBreakMinutes : breakMinutes);
  }

  /* ---- 下午活动（课外活动） ---- */
  if (config.afternoonActivityEnabled) {
    addRow(minutesOf(config.afternoonActivityAt), config.afternoonActivityName, 'activity');
  }

  /* ---- 放学：与最后一节下课相差 ≤5 分钟时合并，避免两条铃挨着响 ---- */
  const dismissMinutes = minutesOf(config.dismissTime);
  if (config.afternoonPeriods > 0) {
    if (Math.abs(dismissMinutes - lastDayEnd) <= 5) {
      addRow(dismissMinutes, '放学', 'dismiss');
    } else {
      const lastNo = config.morningPeriods + config.afternoonPeriods;
      addRow(lastDayEnd, `第${toChineseNumber(lastNo)}节下课`, 'break');
      addRow(dismissMinutes, '放学', 'dismiss');
    }
  } else {
    addRow(dismissMinutes, '放学', 'dismiss');
  }

  /* ---- 晚自习 ---- */
  let lastEveningEnd = null;
  if (config.eveningEnabled && config.eveningPeriods > 0) {
    let eveningCursor = minutesOf(config.eveningStart);
    for (let i = 1; i <= config.eveningPeriods; i += 1) {
      addRow(eveningCursor, `晚自习${toChineseNumber(i)}`, 'pre');
      const end = eveningCursor + config.eveningPeriodMinutes;
      lastEveningEnd = end;
      if (i < config.eveningPeriods) {
        addRow(end, '晚自习课间', 'break');
      } else {
        addRow(end, '晚自习结束', 'dismiss');
      }
      eveningCursor += config.eveningPeriodMinutes + config.eveningBreakMinutes;
    }
  }

  /* ---- 熄灯 ---- */
  const lightsOutMinutes = minutesOf(config.lightsOut);
  addRow(lightsOutMinutes, '熄灯', 'notice');

  /* ---- 配置体检（供前端提示） ---- */
  if (config.includeReading && config.readingMinutes > 0) {
    const readingEnd = readingStart + config.readingMinutes;
    if (readingEnd > morningStart) {
      warnings.push(
        `早读结束（${minutesToTime(readingEnd)}）晚于上午上课（${config.morningStart}）`,
      );
    }
  }

  if (config.activityEnabled) {
    const activityMinutes = minutesOf(config.activityAt);
    // 课间操应落在大课间窗口内（第 longBreakAfterPeriod 节下课 ~ 下一节上课）
    const insideLongBreak = longBreakWindows.some(
      (w) => activityMinutes >= w.start && activityMinutes < w.end,
    );
    if (!insideLongBreak) {
      warnings.push(`课间操时间（${config.activityAt}）不在大课间窗口内`);
    }
  }

  if (lastDayEnd !== null && dismissMinutes < lastDayEnd) {
    warnings.push(
      `放学时间（${config.dismissTime}）早于最后一节下课（${minutesToTime(lastDayEnd)}）`,
    );
  }

  if (lastEveningEnd !== null && lightsOutMinutes < lastEveningEnd) {
    warnings.push(
      `熄灯时间（${config.lightsOut}）早于晚自习结束（${minutesToTime(lastEveningEnd)}）`,
    );
  }

  const rowsByMinute = new Map();
  for (const row of rows) {
    const minutes = parseTimeToMinutes(row.time);
    if (minutes === null) continue;
    if (!rowsByMinute.has(minutes)) rowsByMinute.set(minutes, []);
    rowsByMinute.get(minutes).push(row);
  }
  for (const minutes of [...rowsByMinute.keys()].sort((a, b) => a - b)) {
    const list = rowsByMinute.get(minutes);
    if (list.length > 1) {
      const names = list.map((row) => `「${row.name}」`).join('、');
      warnings.push(`时间重叠：${minutesToTime(minutes)} 同时存在${names}`);
    }
  }

  if (!rows.some((row) => row.type === 'class')) {
    warnings.push('白天没有任何上课（class）行，请检查上午/下午节数与起始时间');
  }

  /* ---- 统一按时间排序输出 ---- */
  rows.sort(
    (a, b) =>
      parseTimeToMinutes(a.time) - parseTimeToMinutes(b.time) ||
      a.name.localeCompare(b.name, 'zh-CN'),
  );

  const summary = {
    periods: rows.filter((row) => row.type === 'class').length,
    firstTime: rows.length ? rows[0].time : null,
    lastTime: rows.length ? rows[rows.length - 1].time : null,
  };
  return { config, rows, warnings, summary };
}

/* ------------------------------------------------------------------ */
/* 作息表校验                                                          */
/* ------------------------------------------------------------------ */

const ISSUE_LEVEL_RANK = { error: 0, warn: 1, info: 2 };

/** 读取「正式铃」设置（缺省启用、上课后 2 分钟） */
function resolveFormalBell(state) {
  const raw = state?.settings?.formalBell;
  const src = isPlainObject(raw) ? raw : {};
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : true,
    offsetMinutes: Number.isFinite(src.offsetMinutes) ? Math.round(src.offsetMinutes) : 2,
  };
}

/**
 * 作息表体检：返回稳定结构供前端「校验」面板展示。
 * 检查项：同一时间多条日程 / 引用的铃声不存在 / 停用日程汇总 /
 * 正式铃派生冲突（与其它日程撞时间、派生时间越界、同刻多条上课）。
 * @param {any} state 完整状态（只读，不修改）
 * @returns {{ ok:boolean, level:'ok'|'warn'|'error',
 *            counts:{error:number,warn:number,info:number},
 *            issues:{level:'ok'|'warn'|'error', code:string, message:string,
 *                    scheduleId?:string, time?:string}[] }}
 */
export function auditSchedules(state) {
  const issues = [];
  const pushIssue = (level, code, message, extra = {}) => {
    const issue = { level, code, message };
    if (extra.scheduleId) issue.scheduleId = extra.scheduleId;
    if (extra.time) issue.time = extra.time;
    issues.push(issue);
  };

  const schedules = Array.isArray(state?.schedules) ? state.schedules : [];
  const bells = Array.isArray(state?.bells) ? state.bells : [];
  const bellIds = new Set(bells.filter((b) => b && typeof b.id === 'string').map((b) => b.id));

  const enabled = [];
  let disabledCount = 0;
  for (const schedule of schedules) {
    if (!schedule || typeof schedule !== 'object') continue;
    if (schedule.enabled === false) {
      disabledCount += 1;
      continue;
    }
    enabled.push(schedule);
  }

  /* ---- 按时间分组（只统计启用的日程；HH:MM 已保证，无亚分钟间隔可查） ---- */
  const byMinutes = new Map();
  for (const schedule of enabled) {
    const minutes = parseTimeToMinutes(schedule.time);
    if (minutes === null) continue;
    if (!byMinutes.has(minutes)) byMinutes.set(minutes, []);
    byMinutes.get(minutes).push(schedule);
  }

  /* ---- 同一时间多条日程 ---- */
  const sortedMinutes = [...byMinutes.keys()].sort((a, b) => a - b);
  for (const minutes of sortedMinutes) {
    const list = byMinutes.get(minutes);
    if (list.length < 2) continue;
    const names = list.map((s) => s.name || '未命名日程').join('、');
    pushIssue('warn', 'duplicate-time', `同一时间 ${minutesToTime(minutes)} 存在 ${list.length} 条日程：${names}`, {
      scheduleId: list[0].id,
      time: minutesToTime(minutes),
    });
  }

  /* ---- 铃声缺失（停用日程不逐条报，只汇总） ---- */
  for (const schedule of enabled) {
    if (!schedule.bellId) {
      pushIssue('error', 'missing-bell', `「${schedule.name || '未命名日程'}」未设置铃声`, {
        scheduleId: schedule.id,
        time: schedule.time,
      });
      continue;
    }
    if (!bellIds.has(schedule.bellId)) {
      pushIssue(
        'error',
        'missing-bell',
        `「${schedule.name || '未命名日程'}」引用的铃声 ${schedule.bellId} 不存在`,
        { scheduleId: schedule.id, time: schedule.time },
      );
    }
  }

  if (disabledCount > 0) {
    pushIssue('info', 'disabled-summary', `有 ${disabledCount} 条日程已停用，不参与打铃检查`);
  }

  /* ---- 正式铃派生检查 ---- */
  const formal = resolveFormalBell(state);
  if (formal.enabled) {
    const classSchedules = enabled.filter(
      (schedule) => schedule.type === 'class' && parseTimeToMinutes(schedule.time) !== null,
    );

    // 同一时间存在多条 class → 只报一个 warn
    const classByMinutes = new Map();
    for (const schedule of classSchedules) {
      const minutes = parseTimeToMinutes(schedule.time);
      if (!classByMinutes.has(minutes)) classByMinutes.set(minutes, []);
      classByMinutes.get(minutes).push(schedule);
    }
    for (const minutes of [...classByMinutes.keys()].sort((a, b) => a - b)) {
      const list = classByMinutes.get(minutes);
      if (list.length < 2) continue;
      pushIssue(
        'warn',
        'formal-duplicate',
        `${minutesToTime(minutes)} 有 ${list.length} 条上课日程，正式铃重复`,
        { scheduleId: list[0].id, time: minutesToTime(minutes) },
      );
    }

    let derivedCount = 0;
    for (const schedule of classSchedules) {
      const baseMinutes = parseTimeToMinutes(schedule.time);
      const derivedMinutes = baseMinutes + formal.offsetMinutes;
      derivedCount += 1;

      if (derivedMinutes > 24 * 60 - 1) {
        pushIssue(
          'error',
          'formal-overflow',
          `「${schedule.name || '未命名日程'}」${schedule.time} 的正式铃（+${formal.offsetMinutes} 分钟）超出当天 23:59`,
          { scheduleId: schedule.id, time: schedule.time },
        );
        continue;
      }

      const derivedTime = minutesToTime(derivedMinutes);
      const collided = (byMinutes.get(derivedMinutes) || []).filter((s) => s !== schedule);
      if (collided.length > 0) {
        const names = collided.map((s) => `「${s.name || '未命名日程'}」`).join('、');
        pushIssue(
          'warn',
          'formal-collision',
          `「${schedule.name || '未命名日程'}」${schedule.time} 的正式铃 ${derivedTime} 与${names}撞时间`,
          { scheduleId: schedule.id, time: derivedTime },
        );
      }
    }

    pushIssue(
      'info',
      'formal-summary',
      `正式铃已启用（上课后 ${formal.offsetMinutes} 分钟），共派生 ${derivedCount} 条`,
    );
  }

  /* ---- 统计并排序（error → warn → info） ---- */
  const counts = { error: 0, warn: 0, info: 0 };
  for (const issue of issues) counts[issue.level] += 1;
  const level = counts.error > 0 ? 'error' : counts.warn > 0 ? 'warn' : 'ok';
  issues.sort((a, b) => ISSUE_LEVEL_RANK[a.level] - ISSUE_LEVEL_RANK[b.level]);
  return { ok: level === 'ok', level, counts, issues };
}
