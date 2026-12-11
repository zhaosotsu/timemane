/**
 * AI 调整操作：操作 schema、校验、预览与应用（纯函数，无副作用）。
 *
 * 设计要点：
 * - 所有操作都先 validate，只要有 1 条错误就整体不应用；
 * - previewOperations 基于深拷贝模拟，绝不修改传入的 state；
 * - applyOperations 原地修改 store.update 的 draft（或任意深拷贝状态）；
 * - 任何操作都按数组顺序依次执行。
 *
 * 依赖约定（由 src/core/timetable.js 提供，本模块不实现生成逻辑）：
 * - normalizeTimetableConfig(raw) → 干净的 config
 * - generateTimetableRows(config) → { rows:[{time,name,type}], warnings, config }
 */
import { newId } from '../core/state.js';
import { generateTimetableRows, normalizeTimetableConfig } from '../core/timetable.js';

/** 支持的日程类型（与 core/state.js 的 SCHEDULE_TYPES 保持一致） */
const SCHEDULE_TYPES = [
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

/** 类型 → 默认内置铃声（与 core/state.js 的 TYPE_DEFAULT_BELL 保持一致） */
const TYPE_DEFAULT_BELL = {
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

const CALENDAR_KINDS = ['holiday', 'workday'];

/** 每天（空数组语义也是每天；统一用 1-7 表达） */
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

const WEEKDAY_SHORT = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 星期数组 → 「每天 / 周一至周五 / 周末 / 周一、周三」 */
function describeDays(days) {
  const list = [...new Set(days)].sort((a, b) => a - b);
  if (list.length === 0 || list.length === 7) return '每天';
  if (list.length === 5 && list.every((d, index) => d === index + 1)) return '周一至周五';
  if (list.length === 2 && list[0] === 6 && list[1] === 7) return '周末';
  return list.map((d) => WEEKDAY_SHORT[d - 1]).join('、');
}

/** 供提示词使用的操作 schema 摘要（英文 JSON schema + 中文规则） */
export const OPERATIONS_DOC = `operations 是一个数组，按顺序执行；每项是一个操作对象：
1) 整体平移 {"op":"shift","minutes":5,"scope":{"types":["class"],"ids":["sched-xxx"],"fromTime":"00:00","toTime":"11:59"}}
   minutes 可为负数（负 = 提前）；scope 省略表示全部日程；超出 00:00-23:59 的条目会被丢弃并给出 warning。
2) 改单条时间 {"op":"setTime","id":"sched-xxx","time":"08:05"}   // time 必须是 HH:MM
3) 换铃声 {"op":"setBell","ids":["sched-xxx"],"bellId":"builtin-class"}
4) 改音量 {"op":"setVolume","ids":["sched-xxx"],"volume":60}     // volume=null 表示跟随全局默认音量
5) 启用 {"op":"enable","ids":[...]}；停用 {"op":"disable","ids":[...]}；删除 {"op":"delete","ids":[...]}
6) 新增日程 {"op":"addSchedule","schedule":{"name":"第一节上课","time":"08:00","days":[1,2,3,4,5],"bellId":"builtin-class","type":"class","volume":null}}
   days 省略默认每天 [1,2,3,4,5,6,7]；bellId/type 省略时按 type 自动匹配默认铃声。
7) 改哪些天响铃 {"op":"setDays","ids":["sched-xxx"],"days":[1,2,3,4,5,6,7]}
   days 是星期数组（周一=1 … 周日=7）；[] 或 [1,2,3,4,5,6,7] 都表示每天；工作日= [1,2,3,4,5]；只周末= [6,7]。
   用户说「每天响铃」「包括周末都要响」「只在工作日响」时都用这个操作，把相关日程的 days 设置好。
8) 某天停铃 {"op":"muteDay","date":"2026-10-01","name":"国庆节"}   // 这一天完全不响铃（假日/临时停铃）
9) 取消某天停铃 {"op":"unmuteDay","date":"2026-10-01"}            // 恢复成正常响铃
10) 正式铃 {"op":"formalBell","enabled":true,"offsetMinutes":2}   // offsetMinutes 取值 1-15
11) 按节次重生成整份作息 {"op":"regenerateTimetable","config":{...},"mode":"replace"}
    config 为作息生成参数（如 periodMinutes/breakMinutes）；mode: replace=替换全部日程，append=追加。
12) 单条日程的正式铃 {"op":"setScheduleFormal","ids":["sched-xxx"],"enabled":false,"offsetMinutes":5,"bellId":"builtin-formal","volume":40}
    enabled:false=这条日程不响正式铃；enabled:true=恢复响（跟随全局）。
    offsetMinutes(1-15) / bellId / volume(0-100) 省略或设 null 表示跟随全局正式铃设置；全部省略且 enabled:true 等于恢复跟随全局。
    只有类型为「上课」的日程会派生正式铃。

中文规则：
- 本系统默认「每天响铃」：包括周末在内的任何日期都会按日程执行，不再自动区分工作日/假日。
- 唯一的例外是停铃日：只有 muteDay 标记的日期不响铃；unmuteDay 取消停铃。
- 用户说「改成每天响铃 / 每天都响」→ 对相关日程用 setDays，days 设为 [] 或 [1,2,3,4,5,6,7]。
- 用户说「明天/后天/下周一不响铃、放假、停铃」→ 先把相对说法换算成 YYYY-MM-DD，再用 muteDay。
- 用户说「恢复响铃 / 明天正常响铃」→ unmuteDay。
- 用户说「只有上午几节响正式铃 / 第X节不要正式铃 / 正式铃换成XX铃声 / 正式铃延后X分钟」→ setScheduleFormal（先按摘要里的日程 id 找到对应上课日程）。
- 日期一律使用服务器本地时间，格式 YYYY-MM-DD。
- 只能使用摘要中真实出现的 日程 id / 铃声 id，绝对不要臆造 id。
- 不确定用户意图时返回空 operations，并在 summary 中说明需要用户补充什么。
- 输出必须是 JSON 对象 {"summary":"一句话中文概括","operations":[...]}，不要输出解释或 Markdown 代码块。`;

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepClone(value) {
  if (value === null || value === undefined) return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      /* 含不可克隆值时回退 JSON */
    }
  }
  return JSON.parse(JSON.stringify(value));
}

/** 是否合法 HH:MM（允许 8:5 这类写法） */
function isValidTime(value) {
  if (typeof value !== 'string') return false;
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(value.trim());
  if (!m) return false;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

/** 规范化为 HH:MM；非法返回 null */
function normalizeTime(value) {
  if (!isValidTime(value)) return null;
  const [hour, minute] = value.trim().split(':').map(Number);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** "HH:MM" → 当天分钟数；非法返回 null */
function timeToMinutes(value) {
  const normalized = normalizeTime(value);
  if (!normalized) return null;
  const [hour, minute] = normalized.split(':').map(Number);
  return hour * 60 + minute;
}

/** 平移 "HH:MM"；越界返回 null */
function shiftTimeValue(value, deltaMinutes) {
  const base = timeToMinutes(value);
  if (base === null || !Number.isFinite(deltaMinutes)) return null;
  const next = base + Math.round(deltaMinutes);
  if (next < 0 || next > 24 * 60 - 1) return null;
  return `${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`;
}

/** 是否合法 YYYY-MM-DD */
function isValidDateKey(value) {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return false;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return (
    date.getFullYear() === Number(m[1]) &&
    date.getMonth() === Number(m[2]) - 1 &&
    date.getDate() === Number(m[3])
  );
}

/** 取状态里的日程数组（容错） */
function schedulesOf(state) {
  return Array.isArray(state?.schedules) ? state.schedules : [];
}

/** 取状态里的铃声数组（容错） */
function bellsOf(state) {
  return Array.isArray(state?.bells) ? state.bells : [];
}

function findSchedule(state, id) {
  return schedulesOf(state).find((item) => item && item.id === id) || null;
}

function findBell(state, id) {
  return bellsOf(state).find((item) => item && item.id === id) || null;
}

/** 按类型选默认铃声；库存里没有该内置铃声时退化为第一条铃声 */
function defaultBellFor(state, type) {
  const bells = bellsOf(state);
  const hasBell = (id) => bells.some((bell) => bell && bell.id === id);
  const preferred = TYPE_DEFAULT_BELL[type] || 'builtin-notice';
  if (hasBell(preferred)) return preferred;
  return bells.find((bell) => bell && typeof bell.id === 'string')?.id || '';
}

/** 日程摘要字段（预览 diff 用） */
function pickSchedule(schedule) {
  return {
    id: schedule.id,
    name: schedule.name,
    time: schedule.time,
    days: Array.isArray(schedule.days) ? [...schedule.days] : [],
    bellId: schedule.bellId,
    type: schedule.type,
    enabled: schedule.enabled !== false,
    volume: schedule.volume === null || schedule.volume === undefined ? null : schedule.volume,
    formal: isPlainObject(schedule.formal) ? deepClone(schedule.formal) : null,
  };
}

/** 计算 before/after 之间变化的字段名 */
function changedFields(before, after) {
  const fields = ['name', 'time', 'days', 'bellId', 'type', 'enabled', 'volume', 'formal'];
  return fields.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
}

/** 空 diff 结构 */
function emptyDiff() {
  return { added: [], updated: [], removed: [], calendar: [], settings: [] };
}

/** 判断日程是否命中 shift 的 scope */
function matchesScope(schedule, scope) {
  if (!isPlainObject(scope)) return true;
  if (Array.isArray(scope.ids) && scope.ids.length > 0 && !scope.ids.includes(schedule.id)) return false;
  if (Array.isArray(scope.types) && scope.types.length > 0 && !scope.types.includes(schedule.type)) return false;
  const minutes = timeToMinutes(schedule.time);
  if (minutes === null) return false;
  if (typeof scope.fromTime === 'string') {
    const from = timeToMinutes(scope.fromTime);
    if (from !== null && minutes < from) return false;
  }
  if (typeof scope.toTime === 'string') {
    const to = timeToMinutes(scope.toTime);
    if (to !== null && minutes > to) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

/**
 * 校验操作数组是否可应用（不修改 state、不抛异常）。
 * @param {object} state 当前状态
 * @param {any} operations 操作数组
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateOperations(state, operations) {
  const errors = [];
  if (!Array.isArray(operations)) {
    return { ok: false, errors: ['operations 必须是数组'] };
  }
  if (operations.length === 0) return { ok: true, errors: [] };

  const schedules = schedulesOf(state);
  const bells = bellsOf(state);
  const scheduleExists = (id) => schedules.some((item) => item && item.id === id);
  const bellExists = (id) => bells.some((item) => item && item.id === id);

  operations.forEach((operation, index) => {
    const tag = `第 ${index + 1} 条操作`;
    if (!isPlainObject(operation)) {
      errors.push(`${tag}不是对象`);
      return;
    }
    const op = operation.op;
    const label = `${tag}（${String(op)}）`;
    const fail = (message) => errors.push(`${label}：${message}`);

    switch (op) {
      case 'shift': {
        if (!Number.isFinite(operation.minutes)) {
          fail('minutes 必须是数字');
          break;
        }
        if (Math.round(operation.minutes) === 0) {
          fail('minutes 不能为 0');
          break;
        }
        if (operation.scope !== undefined && operation.scope !== null) {
          if (!isPlainObject(operation.scope)) {
            fail('scope 必须是对象');
            break;
          }
          const scope = operation.scope;
          if (scope.types !== undefined) {
            if (!Array.isArray(scope.types)) fail('scope.types 必须是数组');
            else {
              for (const type of scope.types) {
                if (!SCHEDULE_TYPES.includes(type)) fail(`未知日程类型 ${String(type)}`);
              }
            }
          }
          if (scope.ids !== undefined) {
            if (!Array.isArray(scope.ids)) fail('scope.ids 必须是数组');
            else {
              for (const id of scope.ids) {
                if (typeof id !== 'string' || !scheduleExists(id)) fail(`日程 ${String(id)} 不存在`);
              }
            }
          }
          if (scope.fromTime !== undefined && !isValidTime(scope.fromTime)) {
            fail(`scope.fromTime 不是合法时间：${String(scope.fromTime)}`);
          }
          if (scope.toTime !== undefined && !isValidTime(scope.toTime)) {
            fail(`scope.toTime 不是合法时间：${String(scope.toTime)}`);
          }
        }
        break;
      }
      case 'setTime': {
        if (typeof operation.id !== 'string' || !scheduleExists(operation.id)) {
          fail(`日程 ${String(operation.id)} 不存在`);
          break;
        }
        if (!isValidTime(operation.time)) fail(`时间不合法：${String(operation.time)}`);
        break;
      }
      case 'setBell': {
        const ids = operation.ids;
        if (!Array.isArray(ids) || ids.length === 0) {
          fail('ids 必须是非空数组');
          break;
        }
        for (const id of ids) {
          if (typeof id !== 'string' || !scheduleExists(id)) fail(`日程 ${String(id)} 不存在`);
        }
        if (typeof operation.bellId !== 'string' || !bellExists(operation.bellId)) {
          fail(`铃声 ${String(operation.bellId)} 不存在`);
        }
        break;
      }
      case 'setVolume': {
        const ids = operation.ids;
        if (!Array.isArray(ids) || ids.length === 0) {
          fail('ids 必须是非空数组');
          break;
        }
        for (const id of ids) {
          if (typeof id !== 'string' || !scheduleExists(id)) fail(`日程 ${String(id)} 不存在`);
        }
        const volume = operation.volume;
        if (volume !== null && volume !== undefined) {
          if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 100) {
            fail(`音量必须是 0-100 的数字或 null：${String(volume)}`);
          }
        }
        break;
      }
      case 'enable':
      case 'disable': {
        const ids = operation.ids;
        if (!Array.isArray(ids) || ids.length === 0) {
          fail('ids 必须是非空数组');
          break;
        }
        for (const id of ids) {
          if (typeof id !== 'string' || !scheduleExists(id)) fail(`日程 ${String(id)} 不存在`);
        }
        break;
      }
      case 'delete': {
        const ids = operation.ids;
        if (!Array.isArray(ids) || ids.length === 0) {
          fail('ids 必须是非空数组');
          break;
        }
        for (const id of ids) {
          if (typeof id !== 'string' || !scheduleExists(id)) fail(`日程 ${String(id)} 不存在，无法删除`);
        }
        break;
      }
      case 'addSchedule': {
        const schedule = operation.schedule;
        if (!isPlainObject(schedule)) {
          fail('schedule 必须是对象');
          break;
        }
        if (typeof schedule.name !== 'string' || !schedule.name.trim() || schedule.name.trim().length > 40) {
          fail('schedule.name 必须是 1-40 个字符');
        }
        if (!isValidTime(schedule.time)) fail(`schedule.time 不合法：${String(schedule.time)}`);
        if (schedule.days !== undefined) {
          if (!Array.isArray(schedule.days)) fail('schedule.days 必须是数组');
          else {
            for (const day of schedule.days) {
              if (!Number.isInteger(day) || day < 1 || day > 7) fail(`schedule.days 含非法星期：${String(day)}`);
            }
          }
        }
        if (schedule.type !== undefined && !SCHEDULE_TYPES.includes(schedule.type)) {
          fail(`未知日程类型：${String(schedule.type)}`);
        }
        if (schedule.bellId !== undefined) {
          if (typeof schedule.bellId !== 'string' || !bellExists(schedule.bellId)) {
            fail(`铃声 ${String(schedule.bellId)} 不存在`);
          }
        }
        const volume = schedule.volume;
        if (volume !== undefined && volume !== null) {
          if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 100) {
            fail(`schedule.volume 必须是 0-100 的数字或 null：${String(volume)}`);
          }
        }
        break;
      }
      case 'setDays': {
        const ids = operation.ids;
        if (!Array.isArray(ids) || ids.length === 0) {
          fail('ids 必须是非空数组');
          break;
        }
        for (const id of ids) {
          if (typeof id !== 'string' || !scheduleExists(id)) fail(`日程 ${String(id)} 不存在`);
        }
        if (!Array.isArray(operation.days)) {
          fail('days 必须是数组');
          break;
        }
        for (const day of operation.days) {
          if (!Number.isInteger(day) || day < 1 || day > 7) fail(`days 含非法星期：${String(day)}`);
        }
        break;
      }
      case 'setScheduleFormal': {
        const ids = operation.ids;
        if (!Array.isArray(ids) || ids.length === 0) {
          fail('ids 必须是非空数组');
          break;
        }
        for (const id of ids) {
          if (typeof id !== 'string' || !scheduleExists(id)) fail(`日程 ${String(id)} 不存在`);
        }
        if (operation.enabled !== undefined && typeof operation.enabled !== 'boolean') {
          fail('enabled 必须是布尔值');
        }
        if (operation.offsetMinutes !== undefined && operation.offsetMinutes !== null) {
          const offset = operation.offsetMinutes;
          if (!Number.isInteger(offset) || offset < 1 || offset > 15) {
            fail(`offsetMinutes 必须是 1-15 的整数：${String(offset)}`);
          }
        }
        if (operation.bellId !== undefined && operation.bellId !== null) {
          if (typeof operation.bellId !== 'string' || !bellExists(operation.bellId)) {
            fail(`铃声 ${String(operation.bellId)} 不存在`);
          }
        }
        if (operation.volume !== undefined && operation.volume !== null) {
          const volume = operation.volume;
          if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
            fail(`volume 必须是 0-100 的数字或 null：${String(volume)}`);
          }
        }
        break;
      }
      case 'muteDay': {
        if (!isValidDateKey(operation.date)) {
          fail(`日期不合法：${String(operation.date)}（应为 YYYY-MM-DD）`);
        }
        if (operation.name !== undefined && (typeof operation.name !== 'string' || operation.name.length > 40)) {
          fail('name 必须是不超过 40 字的字符串');
        }
        break;
      }
      case 'unmuteDay': {
        if (!isValidDateKey(operation.date)) {
          fail(`日期不合法：${String(operation.date)}（应为 YYYY-MM-DD）`);
        }
        break;
      }
      case 'calendar': {
        if (!isValidDateKey(operation.date)) {
          fail(`日期不合法：${String(operation.date)}（应为 YYYY-MM-DD）`);
        }
        if (!CALENDAR_KINDS.includes(operation.kind)) {
          fail(
            `未知日历类型：${String(operation.kind)}（holiday=停铃日 / workday=取消停铃）`,
          );
        }
        if (operation.name !== undefined && (typeof operation.name !== 'string' || operation.name.length > 40)) {
          fail('name 必须是不超过 40 字的字符串');
        }
        break;
      }
      case 'calendarRemove': {
        if (!isValidDateKey(operation.date)) {
          fail(`日期不合法：${String(operation.date)}（应为 YYYY-MM-DD）`);
        }
        break;
      }
      case 'formalBell': {
        if (operation.enabled === undefined && operation.offsetMinutes === undefined) {
          fail('至少需要 enabled 或 offsetMinutes 之一');
          break;
        }
        if (operation.enabled !== undefined && typeof operation.enabled !== 'boolean') {
          fail('enabled 必须是布尔值');
        }
        if (operation.offsetMinutes !== undefined) {
          const offset = operation.offsetMinutes;
          if (!Number.isInteger(offset) || offset < 1 || offset > 15) {
            fail(`offsetMinutes 必须是 1-15 的整数：${String(offset)}`);
          }
        }
        break;
      }
      case 'regenerateTimetable': {
        if (!isPlainObject(operation.config)) {
          fail('config 必须是对象');
          break;
        }
        if (operation.mode !== undefined && operation.mode !== 'replace' && operation.mode !== 'append') {
          fail(`未知 mode：${String(operation.mode)}（replace/append）`);
          break;
        }
        try {
          const clean = normalizeTimetableConfig(operation.config);
          const generated = generateTimetableRows(clean);
          if (!generated || !Array.isArray(generated.rows) || generated.rows.length === 0) {
            fail('按该配置生成的作息为空');
          }
        } catch (error) {
          fail(`作息配置不合法：${error?.message || error}`);
        }
        break;
      }
      default:
        fail(`未知操作类型：${String(op)}`);
    }
  });

  return { ok: errors.length === 0, errors };
}

/* ------------------------------------------------------------------ */
/* 执行（内部）                                                        */
/* ------------------------------------------------------------------ */

/**
 * 在给定状态上按顺序执行操作（原地修改）。
 * @param {object} state 被修改的状态（可以是 draft 或深拷贝）
 * @param {object[]} operations 已通过校验的操作数组
 * @param {{ diff: object|null }} context diff 收集器；preview 时传对象，apply 时传 null
 * @returns {{ warnings: string[], appliedCount: number, summary: string }}
 */
function runOperations(state, operations, context) {
  const warnings = [];
  const summaryParts = [];
  const diff = context ? context.diff : null;
  if (!state || typeof state !== 'object') {
    return { warnings: ['状态为空，无法执行'], appliedCount: 0, summary: '没有执行任何变更' };
  }
  if (!Array.isArray(state.schedules)) state.schedules = [];
  let appliedCount = 0;

  /** 记录一条日程的更新 */
  const markUpdated = (before, after) => {
    if (!diff) return;
    const fields = changedFields(before, after);
    if (fields.length === 0) return;
    diff.updated.push({
      id: after.id,
      name: after.name,
      before,
      after: pickSchedule(after),
      fields,
    });
  };

  for (const operation of operations) {
    switch (operation.op) {
      case 'shift': {
        const delta = Math.round(operation.minutes);
        const scope = isPlainObject(operation.scope) ? operation.scope : null;
        let matched = 0;
        let shifted = 0;
        let dropped = 0;
        for (const schedule of state.schedules) {
          if (!schedule || !matchesScope(schedule, scope)) continue;
          matched += 1;
          const next = shiftTimeValue(schedule.time, delta);
          if (!next) {
            dropped += 1;
            warnings.push(`日程「${schedule.name}」（${schedule.time}）平移后超出当天范围，已丢弃`);
            continue;
          }
          if (next === schedule.time) continue;
          const before = pickSchedule(schedule);
          schedule.time = next;
          shifted += 1;
          appliedCount += 1;
          markUpdated(before, schedule);
        }
        if (matched === 0) {
          summaryParts.push('没有匹配到需要平移的日程');
        } else {
          const direction = delta > 0 ? '顺延' : '提前';
          summaryParts.push(
            `${shifted} 条日程整体${direction} ${Math.abs(delta)} 分钟${dropped ? `（${dropped} 条越界已丢弃）` : ''}`,
          );
        }
        break;
      }
      case 'setTime': {
        const schedule = findSchedule(state, operation.id);
        const time = normalizeTime(operation.time);
        if (!schedule || !time) {
          warnings.push(`日程 ${String(operation.id)} 不存在或时间不合法，已跳过`);
          break;
        }
        if (schedule.time !== time) {
          const before = pickSchedule(schedule);
          schedule.time = time;
          appliedCount += 1;
          markUpdated(before, schedule);
        }
        summaryParts.push(`把「${schedule.name}」时间改为 ${time}`);
        break;
      }
      case 'setBell': {
        const bell = findBell(state, operation.bellId);
        const ids = new Set(operation.ids);
        let count = 0;
        for (const schedule of state.schedules) {
          if (!schedule || !ids.has(schedule.id)) continue;
          if (schedule.bellId !== operation.bellId) {
            const before = pickSchedule(schedule);
            schedule.bellId = operation.bellId;
            count += 1;
            appliedCount += 1;
            markUpdated(before, schedule);
          }
        }
        summaryParts.push(`${count} 条日程铃声改为「${bell ? bell.name : operation.bellId}」`);
        break;
      }
      case 'setVolume': {
        const volume = operation.volume === undefined ? null : operation.volume;
        const normalizedVolume = volume === null ? null : Math.round(volume);
        const ids = new Set(operation.ids);
        let count = 0;
        for (const schedule of state.schedules) {
          if (!schedule || !ids.has(schedule.id)) continue;
          const current = schedule.volume === undefined ? null : schedule.volume;
          if (current !== normalizedVolume) {
            const before = pickSchedule(schedule);
            schedule.volume = normalizedVolume;
            count += 1;
            appliedCount += 1;
            markUpdated(before, schedule);
          }
        }
        summaryParts.push(
          normalizedVolume === null ? `${count} 条日程音量恢复为跟随全局` : `${count} 条日程音量调到 ${normalizedVolume}`,
        );
        break;
      }
      case 'enable':
      case 'disable': {
        const enabled = operation.op === 'enable';
        const ids = new Set(operation.ids);
        let count = 0;
        for (const schedule of state.schedules) {
          if (!schedule || !ids.has(schedule.id)) continue;
          if (schedule.enabled !== enabled) {
            const before = pickSchedule(schedule);
            schedule.enabled = enabled;
            count += 1;
            appliedCount += 1;
            markUpdated(before, schedule);
          }
        }
        summaryParts.push(`${count} 条日程${enabled ? '启用' : '停用'}`);
        break;
      }
      case 'delete': {
        const ids = new Set(operation.ids);
        const removed = [];
        state.schedules = state.schedules.filter((schedule) => {
          if (!schedule || !ids.has(schedule.id)) return true;
          removed.push(schedule);
          return false;
        });
        if (diff) {
          for (const schedule of removed) diff.removed.push(pickSchedule(schedule));
        }
        appliedCount += removed.length;
        summaryParts.push(`删除 ${removed.length} 条日程`);
        break;
      }
      case 'addSchedule': {
        const row = operation.schedule;
        const type = SCHEDULE_TYPES.includes(row.type) ? row.type : 'class';
        const days = Array.isArray(row.days)
          ? [...new Set(row.days.filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))].sort((a, b) => a - b)
          : [...EVERY_DAY];
        const schedule = {
          id: newId('sched'),
          name: row.name.trim().slice(0, 40),
          time: normalizeTime(row.time),
          days: days.length ? days : [...EVERY_DAY],
          bellId:
            typeof row.bellId === 'string' && findBell(state, row.bellId)
              ? row.bellId
              : defaultBellFor(state, type),
          type,
          enabled: true,
          targets: ['all'],
          volume: row.volume === null || row.volume === undefined ? null : Math.round(row.volume),
          remark: '',
        };
        state.schedules.push(schedule);
        if (diff) diff.added.push(pickSchedule(schedule));
        appliedCount += 1;
        summaryParts.push(`新增日程「${schedule.name}」（${schedule.time}）`);
        break;
      }
      case 'setDays': {
        const ids = new Set(operation.ids);
        const next = [...new Set(operation.days.map(Number).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))].sort(
          (a, b) => a - b,
        );
        const normalized = next.length ? next : [...EVERY_DAY];
        let count = 0;
        for (const schedule of state.schedules) {
          if (!schedule || !ids.has(schedule.id)) continue;
          const current = Array.isArray(schedule.days) && schedule.days.length ? [...schedule.days].sort((a, b) => a - b) : [...EVERY_DAY];
          if (current.length === normalized.length && current.every((day, index) => day === normalized[index])) continue;
          const before = pickSchedule(schedule);
          schedule.days = [...normalized];
          count += 1;
          appliedCount += 1;
          markUpdated(before, schedule);
        }
        summaryParts.push(`${count} 条日程改为「${describeDays(normalized)}」响铃`);
        break;
      }
      case 'setScheduleFormal': {
        const ids = new Set(operation.ids);
        let count = 0;
        for (const schedule of state.schedules) {
          if (!schedule || !ids.has(schedule.id)) continue;
          const before = pickSchedule(schedule);
          const next = isPlainObject(schedule.formal) ? { ...schedule.formal } : {};
          if (operation.enabled === false) next.enabled = false;
          else if (operation.enabled === true) delete next.enabled;
          for (const key of ['offsetMinutes', 'bellId', 'volume']) {
            if (!Object.prototype.hasOwnProperty.call(operation, key)) continue;
            const value = operation[key];
            if (value === null) delete next[key];
            else if (key === 'volume') next.volume = Math.round(Number(value));
            else next[key] = value;
          }
          schedule.formal = Object.keys(next).length ? next : undefined;
          markUpdated(before, schedule);
          count += 1;
          appliedCount += 1;
        }
        summaryParts.push(`${count} 条日程的正式铃设置已更新`);
        break;
      }
      case 'muteDay': {
        if (!isPlainObject(state.calendar)) {
          state.calendar = { termStart: '', termEnd: '', overrides: [] };
        }
        if (!Array.isArray(state.calendar.overrides)) state.calendar.overrides = [];
        const name = typeof operation.name === 'string' ? operation.name.trim().slice(0, 40) : '';
        const existing = state.calendar.overrides.find((item) => item && item.date === operation.date);
        if (existing) {
          const before = { kind: existing.kind, name: existing.name || '' };
          existing.kind = 'holiday';
          existing.name = name;
          existing.skip = [];
          existing.extra = [];
          if (diff) diff.calendar.push({ action: 'update', date: operation.date, kind: 'holiday', name, before });
        } else {
          state.calendar.overrides.push({ date: operation.date, kind: 'holiday', name, skip: [], extra: [] });
          if (diff) diff.calendar.push({ action: 'add', date: operation.date, kind: 'holiday', name });
        }
        state.calendar.overrides.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        appliedCount += 1;
        summaryParts.push(`${operation.date} 设为停铃日${name ? `（${name}）` : ''}`);
        break;
      }
      case 'unmuteDay': {
        const beforeCount = Array.isArray(state.calendar?.overrides) ? state.calendar.overrides.length : 0;
        if (beforeCount === 0) {
          warnings.push(`${operation.date} 本来就不是停铃日，已跳过`);
          summaryParts.push('没有需要取消的停铃日');
          break;
        }
        state.calendar.overrides = state.calendar.overrides.filter(
          (item) => !item || item.date !== operation.date,
        );
        const removed = beforeCount - state.calendar.overrides.length;
        if (removed === 0) {
          warnings.push(`${operation.date} 本来就不是停铃日，已跳过`);
          summaryParts.push('没有需要取消的停铃日');
        } else {
          appliedCount += removed;
          if (diff) diff.calendar.push({ action: 'remove', date: operation.date });
          summaryParts.push(`取消 ${operation.date} 停铃（恢复每天响铃）`);
        }
        break;
      }
      case 'calendar': {
        if (!isPlainObject(state.calendar)) state.calendar = { termStart: '', termEnd: '', overrides: [] };
        if (!Array.isArray(state.calendar.overrides)) state.calendar.overrides = [];
        const name = typeof operation.name === 'string' ? operation.name.trim().slice(0, 40) : '';
        if (operation.kind === 'holiday') {
          const existing = state.calendar.overrides.find((item) => item && item.date === operation.date);
          if (existing) {
            existing.kind = 'holiday';
            existing.name = name;
            existing.skip = [];
            existing.extra = [];
          } else {
            state.calendar.overrides.push({ date: operation.date, kind: 'holiday', name, skip: [], extra: [] });
          }
          if (diff) diff.calendar.push({ action: 'add', date: operation.date, kind: 'holiday', name });
          appliedCount += 1;
          summaryParts.push(`${operation.date} 设为停铃日${name ? `（${name}）` : ''}`);
        } else {
          // workday（历史「调休上班」语义）：每天都会响铃了，等价于取消停铃
          const beforeCount = state.calendar.overrides.length;
          state.calendar.overrides = state.calendar.overrides.filter(
            (item) => !item || item.date !== operation.date,
          );
          if (beforeCount === state.calendar.overrides.length) {
            warnings.push(`${operation.date} 本来就不是停铃日`);
            summaryParts.push(`${operation.date} 本来就是正常响铃`);
          } else {
            if (diff) diff.calendar.push({ action: 'remove', date: operation.date });
            appliedCount += 1;
            summaryParts.push(`取消 ${operation.date} 停铃（恢复每天响铃）`);
          }
        }
        state.calendar.overrides.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        break;
      }
      case 'calendarRemove': {
        if (!isPlainObject(state.calendar) || !Array.isArray(state.calendar.overrides)) {
          warnings.push(`${operation.date} 没有日历调整记录，已跳过`);
          summaryParts.push('没有可移除的日历调整');
          break;
        }
        const beforeCount = state.calendar.overrides.length;
        state.calendar.overrides = state.calendar.overrides.filter(
          (item) => !item || item.date !== operation.date,
        );
        const removedCount = beforeCount - state.calendar.overrides.length;
        if (removedCount === 0) {
          warnings.push(`${operation.date} 没有日历调整记录，已跳过`);
          summaryParts.push('没有可移除的日历调整');
        } else {
          appliedCount += removedCount;
          if (diff) diff.calendar.push({ action: 'remove', date: operation.date });
          summaryParts.push(`移除 ${operation.date} 的日历调整`);
        }
        break;
      }
      case 'formalBell': {
        if (!isPlainObject(state.settings)) state.settings = {};
        if (!isPlainObject(state.settings.formalBell)) {
          state.settings.formalBell = {
            enabled: true,
            offsetMinutes: 2,
            bellId: 'builtin-formal',
            volume: null,
          };
        }
        const formalBell = state.settings.formalBell;
        const before = { enabled: formalBell.enabled, offsetMinutes: formalBell.offsetMinutes };
        if (typeof operation.enabled === 'boolean') formalBell.enabled = operation.enabled;
        if (Number.isInteger(operation.offsetMinutes)) formalBell.offsetMinutes = operation.offsetMinutes;
        appliedCount += 1;
        if (diff) {
          diff.settings.push({
            key: 'formalBell',
            before,
            after: { enabled: formalBell.enabled, offsetMinutes: formalBell.offsetMinutes },
          });
        }
        const parts = [];
        if (typeof operation.enabled === 'boolean') parts.push(operation.enabled ? '打开正式铃' : '关闭正式铃');
        if (Number.isInteger(operation.offsetMinutes)) parts.push(`正式铃改为延后 ${operation.offsetMinutes} 分钟`);
        summaryParts.push(parts.join('，'));
        break;
      }
      case 'regenerateTimetable': {
        const mode = operation.mode === 'append' ? 'append' : 'replace';
        let normalized;
        try {
          normalized = normalizeTimetableConfig(operation.config);
        } catch (error) {
          warnings.push(`作息配置不合法：${error?.message || error}`);
          summaryParts.push('没有生成新的作息');
          break;
        }
        let generated;
        try {
          generated = generateTimetableRows(normalized);
        } catch (error) {
          warnings.push(`作息生成失败：${error?.message || error}`);
          summaryParts.push('没有生成新的作息');
          break;
        }
        const rows = Array.isArray(generated?.rows) ? generated.rows : [];
        if (Array.isArray(generated?.warnings)) {
          for (const warning of generated.warnings) warnings.push(`作息生成：${warning}`);
        }
        const cleanConfig = isPlainObject(generated?.config) ? generated.config : normalized;
        const newSchedules = [];
        for (const row of rows) {
          const time = normalizeTime(row?.time);
          if (!time) {
            warnings.push(`忽略生成结果中时间非法的一行：${JSON.stringify(row)}`);
            continue;
          }
          const type = SCHEDULE_TYPES.includes(row.type) ? row.type : 'custom';
          newSchedules.push({
            id: newId('sched'),
            name: String(row.name || `日程 ${time}`).trim().slice(0, 40),
            time,
            days: [...EVERY_DAY],
            bellId: defaultBellFor(state, type),
            type,
            enabled: true,
            targets: ['all'],
            volume: null,
            remark: '',
          });
        }
        const previousTimetable = isPlainObject(state.settings?.timetable)
          ? deepClone(state.settings.timetable)
          : { config: null, appliedAt: '' };
        if (!isPlainObject(state.settings)) state.settings = {};
        state.settings.timetable = { config: deepClone(cleanConfig), appliedAt: new Date().toISOString() };
        if (mode === 'replace') {
          if (diff) {
            for (const schedule of state.schedules) diff.removed.push(pickSchedule(schedule));
          }
          state.schedules = newSchedules;
        } else {
          state.schedules.push(...newSchedules);
        }
        if (diff) {
          for (const schedule of newSchedules) diff.added.push(pickSchedule(schedule));
          diff.settings.push({
            key: 'timetable',
            before: previousTimetable,
            after: { config: deepClone(cleanConfig), appliedAt: state.settings.timetable.appliedAt },
          });
        }
        appliedCount += newSchedules.length;
        summaryParts.push(
          `${mode === 'replace' ? '按配置重新生成（替换原有）' : '按配置追加生成'} ${newSchedules.length} 条日程`,
        );
        break;
      }
      default: {
        warnings.push(`未知操作 ${String(operation.op)}，已跳过`);
      }
    }
  }

  // 日程统一按时间排序（与 core/state.js 的 normalizeState 行为一致）
  if (operations.length > 0) {
    state.schedules.sort((a, b) => {
      if (a.time !== b.time) return a.time < b.time ? -1 : 1;
      return String(a.name).localeCompare(String(b.name), 'zh-CN');
    });
  }

  const summary = summaryParts.filter(Boolean).join('；') || '没有需要执行的变更';
  return { warnings, appliedCount, summary };
}

/* ------------------------------------------------------------------ */
/* 对外 API                                                            */
/* ------------------------------------------------------------------ */

/**
 * 预览操作结果：基于深拷贝模拟，不修改传入的 state。
 * @param {object} state 当前状态
 * @param {object[]} operations 操作数组
 * @returns {{ ok:boolean, diff:object, warnings:string[], errors:string[], summary:string }}
 */
export function previewOperations(state, operations) {
  const errors = validateOperations(state, operations);
  if (!errors.ok) {
    return { ok: false, diff: emptyDiff(), warnings: [], errors: errors.errors, summary: '' };
  }
  const draft = deepClone(state);
  const diff = emptyDiff();
  const result = runOperations(draft, operations, { diff });
  return { ok: true, diff, warnings: result.warnings, errors: [], summary: result.summary };
}

/**
 * 应用操作：原地修改 draftState（store.update 的 draft 或任意深拷贝状态）。
 * 先校验，任何 error 都不做任何修改。
 * @param {object} draftState 被修改的状态
 * @param {object[]} operations 操作数组
 * @returns {{ ok:boolean, warnings:string[], appliedCount:number, errors?:string[] }}
 */
export function applyOperations(draftState, operations) {
  const check = validateOperations(draftState, operations);
  if (!check.ok) {
    return { ok: false, warnings: [], appliedCount: 0, errors: check.errors };
  }
  const result = runOperations(draftState, operations, { diff: null });
  return { ok: true, warnings: result.warnings, appliedCount: result.appliedCount };
}
