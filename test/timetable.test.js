/**
 * 作息生成与校验单测：src/core/timetable.js
 * 运行：node --test test/timetable.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TIMETABLE_DEFAULTS,
  auditSchedules,
  generateTimetableRows,
  normalizeTimetableConfig,
} from '../src/core/timetable.js';
import { parseTimeToMinutes } from '../src/core/scheduler.js';
import { SCHEDULE_TYPES } from '../src/core/state.js';

/* ------------------------------------------------------------------ */
/* 测试夹具                                                            */
/* ------------------------------------------------------------------ */

/** 本校真实作息：默认配置一键生成后必须逐行与这份表一致（29 行） */
const REAL_TIMETABLE = [
  { time: '06:30', name: '起床', type: 'notice' },
  { time: '07:00', name: '早读', type: 'pre' },
  { time: '07:40', name: '早读结束', type: 'break' },
  { time: '07:50', name: '第一节上课', type: 'class' },
  { time: '08:35', name: '第一节下课', type: 'break' },
  { time: '08:45', name: '第二节上课', type: 'class' },
  { time: '09:30', name: '第二节下课', type: 'break' },
  { time: '09:50', name: '课间操', type: 'activity' },
  { time: '10:10', name: '第三节上课', type: 'class' },
  { time: '10:55', name: '第三节下课', type: 'break' },
  { time: '11:05', name: '第四节上课', type: 'class' },
  { time: '11:50', name: '第四节下课', type: 'break' },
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
];

/** 构造一条日程（默认合法、启用、带内置铃声） */
function schedule(overrides = {}) {
  return {
    id: 'sched-x',
    name: '日程',
    time: '08:00',
    days: [1, 2, 3, 4, 5],
    bellId: 'builtin-class',
    type: 'class',
    enabled: true,
    targets: ['all'],
    volume: null,
    remark: '',
    ...overrides,
  };
}

/** 构造体检用的最小状态（铃声只需 id 存在） */
function makeState(overrides = {}) {
  return {
    settings: {},
    bells: [
      { id: 'builtin-class' },
      { id: 'builtin-break' },
      { id: 'builtin-pre' },
      { id: 'builtin-lunch' },
      { id: 'builtin-dismiss' },
      { id: 'builtin-assembly' },
      { id: 'builtin-notice' },
      { id: 'builtin-emergency' },
    ],
    schedules: [],
    ...overrides,
  };
}

/** 取第一条指定名称的行 */
function rowOf(result, name) {
  return result.rows.find((row) => row.name === name);
}

/* ------------------------------------------------------------------ */
/* 生成                                                                */
/* ------------------------------------------------------------------ */

test('默认配置生成 29 行且逐行与本校真实作息一致（0 警告）', () => {
  const result = generateTimetableRows();

  // 逐行 deepEqual：time / name / type 必须完全一致
  assert.deepEqual(result.rows, REAL_TIMETABLE);
  assert.equal(result.rows.length, 29);
  assert.equal(result.summary.periods, 7); // 上午 4 节 + 下午 3 节
  assert.equal(result.summary.firstTime, '06:30');
  assert.equal(result.summary.lastTime, '22:00');
  assert.deepEqual(result.warnings, []);

  // 默认配置：不生成上课预备与午餐，避免和相邻行撞同一分钟
  assert.equal(rowOf(result, '上课预备'), undefined);
  assert.equal(rowOf(result, '午餐'), undefined);

  // 未传参时使用默认配置，返回归一化后的配置副本
  assert.deepEqual(result.config, TIMETABLE_DEFAULTS);
  assert.notEqual(result.config.days, TIMETABLE_DEFAULTS.days);
});

test('大课间：默认第二节后 40 分钟，关闭后恢复普通课间', () => {
  const byDefault = generateTimetableRows();
  assert.equal(rowOf(byDefault, '第二节下课').time, '09:30');
  assert.equal(rowOf(byDefault, '第三节上课').time, '10:10'); // 大课间 40 分钟
  assert.equal(rowOf(byDefault, '课间操').time, '09:50');
  assert.deepEqual(byDefault.warnings, []);

  // longBreakAfterPeriod=0 关闭大课间：第三节 09:40 上课，课间操不再落在大课间窗口内
  const noLongBreak = generateTimetableRows({ longBreakAfterPeriod: 0 });
  assert.equal(rowOf(noLongBreak, '第三节上课').time, '09:40');
  assert.ok(noLongBreak.warnings.some((w) => w.includes('课间操') && w.includes('大课间')));

  // 自定义大课间时长与位置
  const custom = generateTimetableRows({ longBreakAfterPeriod: 3, longBreakMinutes: 30 });
  assert.equal(rowOf(custom, '第三节下课').time, '10:25');
  assert.equal(rowOf(custom, '第四节上课').time, '10:55'); // 10:25 + 30 分钟
  // 09:50 的课间操此时不在第三节后的大课间窗口内
  assert.ok(custom.warnings.some((w) => w.includes('课间操') && w.includes('大课间')));
});

test('activity 落在大课间窗口内不告警，落在窗口外才告警', () => {
  // 大课间窗口 = [09:30, 10:10)，09:50 在内
  assert.deepEqual(generateTimetableRows().warnings, []);

  // 10:30 已在上课时间内
  const late = generateTimetableRows({ activityAt: '10:30' });
  assert.ok(late.warnings.some((w) => w.includes('课间操') && w.includes('10:30')));

  // 窗口起点 09:30 算在内，窗口终点 10:10 不算（下一节已上课）
  // 注意 09:30 / 10:10 会与「第二节下课」「第三节上课」撞分钟，这里只校验大课间窗口提示
  assert.equal(
    generateTimetableRows({ activityAt: '09:30' }).warnings.some((w) => w.includes('大课间')),
    false,
  );
  assert.equal(
    generateTimetableRows({ activityAt: '10:10' }).warnings.some((w) => w.includes('大课间')),
    true,
  );

  // 关闭课间操后不再校验窗口
  const disabled = generateTimetableRows({ activityEnabled: false, activityAt: '10:30' });
  assert.equal(disabled.warnings.some((w) => w.includes('大课间')), false);
});

test('生成行按时间升序且时间格式合法、类型合法', () => {
  const result = generateTimetableRows({
    morningPeriods: 5,
    afternoonPeriods: 3,
    eveningPeriods: 2,
    preMinutes: 5,
  });

  assert.ok(result.rows.length > 0);
  let previous = -1;
  for (const row of result.rows) {
    assert.match(row.time, /^\d{2}:\d{2}$/);
    const minutes = parseTimeToMinutes(row.time);
    assert.notEqual(minutes, null);
    assert.ok(minutes >= previous, `行未按时间升序：${row.time} 在 ${previous} 之后`);
    previous = minutes;
    assert.ok(SCHEDULE_TYPES.includes(row.type), `未知日程类型：${row.type}`);
    assert.equal(typeof row.name, 'string');
    assert.ok(row.name.length > 0);
  }
  assert.equal(result.summary.firstTime, result.rows[0].time);
  assert.equal(result.summary.lastTime, result.rows[result.rows.length - 1].time);
});

test('morningPeriods=0 边界：上午无课，下午从第一节编号', () => {
  const result = generateTimetableRows({ morningPeriods: 0 });
  const classRows = result.rows.filter((row) => row.type === 'class');

  assert.equal(classRows.length, 3); // afternoonPeriods 默认 3
  assert.equal(classRows[0].name, '第一节上课');
  assert.equal(classRows[0].time, '13:50');
  // 大课间规则按全关节次编号：关闭上午后，第 2 节（下午第二节）后仍是大课间
  assert.equal(classRows[classRows.length - 1].name, '第三节上课');
  assert.equal(classRows[classRows.length - 1].time, '16:10');
  assert.equal(rowOf(result, '第一节下课').time, '14:35');
  assert.equal(result.summary.periods, 3);
  assert.ok(
    classRows.every((row) => parseTimeToMinutes(row.time) >= 13 * 60),
    '上午不应出现上课行',
  );

  // 上午、下午都为 0 时，明确提示白天没有任何上课行
  const empty = generateTimetableRows({ morningPeriods: 0, afternoonPeriods: 0 });
  assert.equal(empty.rows.filter((row) => row.type === 'class').length, 0);
  assert.equal(empty.summary.periods, 0);
  assert.ok(empty.warnings.some((w) => w.includes('白天没有任何上课')));
});

test('开关项生效：早读 / 预备 / 活动 / 晚自习 / 午餐可分别关闭', () => {
  const result = generateTimetableRows({
    includeReading: false,
    includePreFirst: false,
    activityEnabled: false,
    afternoonActivityEnabled: false,
    eveningEnabled: false,
  });
  const names = result.rows.map((row) => row.name);
  assert.ok(!names.includes('早读'));
  assert.ok(!names.includes('早读结束'));
  assert.ok(!names.includes('上课预备'));
  assert.ok(!names.includes('课间操'));
  assert.ok(!names.includes('课外活动'));
  assert.ok(!names.some((name) => name.startsWith('晚自习')));
  // 熄灯是固定时间点，晚自习关闭时仍保留
  assert.ok(names.includes('熄灯'));

  // includePreFirst=true 时恢复上课预备（07:40，会与早读结束同分钟 → 由重叠提示兜底）
  const withPre = generateTimetableRows({ includePreFirst: true });
  assert.equal(rowOf(withPre, '上课预备').time, '07:40');
  assert.ok(withPre.warnings.some((w) => w.includes('重叠') && w.includes('07:40')));

  // includeLunch=true 时恢复午餐（11:50，会与第四节下课同分钟 → 由重叠提示兜底）
  const withLunch = generateTimetableRows({ includeLunch: true });
  assert.equal(rowOf(withLunch, '午餐').time, '11:50');
  assert.ok(
    withLunch.warnings.some(
      (w) => w.includes('重叠') && w.includes('11:50') && w.includes('午餐') && w.includes('第四节下课'),
    ),
  );
});

test('放学与最后一节下课相差 ≤5 分钟时合并为一条放学', () => {
  const result = generateTimetableRows({ afternoonPeriods: 1, dismissTime: '14:35' });
  assert.equal(rowOf(result, '放学').time, '14:35');
  assert.equal(result.rows.filter((row) => row.name === '放学').length, 1);
  assert.equal(rowOf(result, '第五节下课'), undefined);

  // 默认 16:25 下课与 17:30 放学相差 65 分钟，两条都保留（见 29 行用例）
  assert.equal(rowOf(generateTimetableRows(), '第七节下课').time, '16:25');
});

test('warnings 能报时间重叠（构造 eveningStart 提前）', () => {
  // 晚自习一 17:30 与默认放学 17:30 撞在同一分钟
  const result = generateTimetableRows({ eveningStart: '17:30' });
  const overlap = result.warnings.find((w) => w.includes('重叠') && w.includes('17:30'));
  assert.ok(overlap, '应提示时间重叠');
  assert.ok(overlap.includes('放学'));
  assert.ok(overlap.includes('晚自习一'));
});

test('warnings 覆盖课间操 / 早读 / 放学 / 熄灯四类异常', () => {
  // 课间操不在大课间窗口内
  const activity = generateTimetableRows({ activityAt: '10:30' });
  assert.ok(activity.warnings.some((w) => w.includes('课间操') && w.includes('大课间')));

  // 早读结束晚于上午上课
  const reading = generateTimetableRows({ readingStart: '07:30', readingMinutes: 60 });
  assert.ok(reading.warnings.some((w) => w.includes('早读结束') && w.includes('晚于上午上课')));

  // 放学早于最后一节下课
  const dismiss = generateTimetableRows({ dismissTime: '16:00' });
  assert.ok(dismiss.warnings.some((w) => w.includes('放学') && w.includes('早于最后一节下课')));

  // 熄灯早于晚自习结束（21:00 起三节晚自习，最后一节 23:50 结束）
  const lights = generateTimetableRows({ eveningStart: '21:00' });
  assert.ok(lights.warnings.some((w) => w.includes('熄灯') && w.includes('早于晚自习结束')));
});

/* ------------------------------------------------------------------ */
/* 归一化                                                              */
/* ------------------------------------------------------------------ */

test('normalize 兜底非法输入并 clamp 数值', () => {
  const config = normalizeTimetableConfig({
    wakeTime: '25:99', // 非法时间
    readingStart: '7:5', // 合法但需补零
    morningStart: null,
    readingMinutes: 999,
    morningPeriods: 99,
    afternoonPeriods: -3,
    periodMinutes: 5,
    breakMinutes: 99,
    longBreakAfterPeriod: 99,
    longBreakMinutes: 999,
    eveningPeriods: 12,
    preMinutes: 999,
    afternoonActivityAt: '25:00',
    days: [0, 8, 3, 3, 'x'],
    activityEnabled: 'yes', // 非布尔 → 回退默认
    includeLunch: 'no',
    activityName: '   ',
    afternoonActivityName: '',
    unknownKey: '不应保留',
  });

  assert.equal(config.wakeTime, '06:30');
  assert.equal(config.readingStart, '07:05');
  assert.equal(config.morningStart, '07:50');
  assert.equal(config.readingMinutes, 90);
  assert.equal(config.morningPeriods, 8);
  assert.equal(config.afternoonPeriods, 0);
  assert.equal(config.periodMinutes, 20);
  assert.equal(config.breakMinutes, 30);
  assert.equal(config.longBreakAfterPeriod, 16);
  assert.equal(config.longBreakMinutes, 120);
  assert.equal(config.eveningPeriods, 8);
  assert.equal(config.preMinutes, 30);
  assert.equal(config.afternoonActivityAt, '16:40');
  assert.deepEqual(config.days, [3]);
  assert.equal(config.activityEnabled, true);
  assert.equal(config.includeLunch, false);
  assert.equal(config.activityName, '课间操');
  assert.equal(config.afternoonActivityName, '课外活动');
  assert.equal('unknownKey' in config, false);
  assert.deepEqual(Object.keys(config).sort(), Object.keys(TIMETABLE_DEFAULTS).sort());
});

test('normalize 接受合法自定义值，null / 非对象 / 空星期回退默认值且不污染默认对象', () => {
  const custom = normalizeTimetableConfig({
    afternoonActivityAt: '5:5',
    longBreakAfterPeriod: 3,
    longBreakMinutes: 20,
    includeLunch: true,
    includePreFirst: true,
    days: [6, 7],
  });
  assert.equal(custom.afternoonActivityAt, '05:05');
  assert.equal(custom.longBreakAfterPeriod, 3);
  assert.equal(custom.longBreakMinutes, 20);
  assert.equal(custom.includeLunch, true);
  assert.equal(custom.includePreFirst, true);
  assert.deepEqual(custom.days, [6, 7]);

  assert.deepEqual(normalizeTimetableConfig(null), TIMETABLE_DEFAULTS);
  assert.deepEqual(normalizeTimetableConfig('不是对象'), TIMETABLE_DEFAULTS);
  assert.deepEqual(normalizeTimetableConfig({ days: [] }).days, [1, 2, 3, 4, 5, 6, 7]);

  const config = normalizeTimetableConfig();
  config.days.push(6);
  config.morningPeriods = 0;
  assert.deepEqual(TIMETABLE_DEFAULTS.days, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(TIMETABLE_DEFAULTS.morningPeriods, 4);
});

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

test('audit 报 duplicate-time（同一时间多条日程）', () => {
  const result = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'a', name: '第一节上课', time: '08:00', type: 'class' }),
        schedule({ id: 'b', name: '通知', time: '08:00', type: 'notice', bellId: 'builtin-notice' }),
      ],
    }),
  );

  const duplicates = result.issues.filter((issue) => issue.code === 'duplicate-time');
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].level, 'warn');
  assert.equal(duplicates[0].time, '08:00');
  assert.ok(duplicates[0].message.includes('08:00'));
  assert.ok(duplicates[0].message.includes('第一节上课'));
  assert.ok(duplicates[0].message.includes('通知'));
  assert.equal(result.level, 'warn');
  assert.equal(result.ok, false);
});

test('audit 报 missing-bell，停用日程只做 info 汇总', () => {
  const missing = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'ghost', name: '幽灵日程', time: '08:00', bellId: 'bell-ghost' }),
      ],
    }),
  );
  const issues = missing.issues.filter((issue) => issue.code === 'missing-bell');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].level, 'error');
  assert.equal(issues[0].scheduleId, 'ghost');
  assert.equal(issues[0].time, '08:00');
  assert.equal(missing.level, 'error');
  assert.equal(missing.counts.error, 1);

  // 停用日程：不逐条报错误/重复，只汇总一条 info
  const disabled = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'off', name: '停用日程', time: '08:00', enabled: false, bellId: 'bell-ghost' }),
        schedule({ id: 'on', name: '第一节上课', time: '08:00', type: 'class' }),
      ],
    }),
  );
  assert.equal(disabled.issues.some((issue) => issue.code === 'missing-bell'), false);
  assert.equal(disabled.issues.some((issue) => issue.code === 'duplicate-time'), false);
  const summary = disabled.issues.filter((issue) => issue.code === 'disabled-summary');
  assert.equal(summary.length, 1);
  assert.equal(summary[0].level, 'info');
  assert.equal(disabled.ok, true);
});

test('audit 报 formal-collision（上课 07:50 派生正式铃 07:52 撞时间）', () => {
  const result = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'cls', name: '第一节上课', time: '07:50', type: 'class' }),
        schedule({ id: 'notice', name: '通知', time: '07:52', type: 'notice', bellId: 'builtin-notice' }),
      ],
    }),
  );

  const collisions = result.issues.filter((issue) => issue.code === 'formal-collision');
  assert.equal(collisions.length, 1);
  assert.equal(collisions[0].level, 'warn');
  assert.equal(collisions[0].scheduleId, 'cls');
  assert.equal(collisions[0].time, '07:52');
  assert.ok(collisions[0].message.includes('07:52'));
  assert.ok(collisions[0].message.includes('通知'));
  assert.equal(result.level, 'warn');

  // 自定义提前分钟数同样生效（提前 5 分钟）
  const custom = auditSchedules(
    makeState({
      settings: { formalBell: { enabled: true, offsetMinutes: 5 } },
      schedules: [
        schedule({ id: 'cls', name: '第一节上课', time: '07:50', type: 'class' }),
        schedule({ id: 'notice', name: '通知', time: '07:55', type: 'notice', bellId: 'builtin-notice' }),
      ],
    }),
  );
  assert.ok(custom.issues.some((issue) => issue.code === 'formal-collision' && issue.time === '07:55'));
});

test('audit 报 formal-overflow（23:58 上课 + 2 分钟超出当天）', () => {
  const result = auditSchedules(
    makeState({
      schedules: [schedule({ id: 'late', name: '晚课', time: '23:58', type: 'class' })],
    }),
  );

  const overflows = result.issues.filter((issue) => issue.code === 'formal-overflow');
  assert.equal(overflows.length, 1);
  assert.equal(overflows[0].level, 'error');
  assert.equal(overflows[0].scheduleId, 'late');
  assert.equal(result.level, 'error');
  assert.equal(result.counts.error, 1);

  // 正式铃关闭时不再派生，也不报越界
  const disabled = auditSchedules(
    makeState({
      settings: { formalBell: { enabled: false } },
      schedules: [schedule({ id: 'late', name: '晚课', time: '23:58', type: 'class' })],
    }),
  );
  assert.equal(disabled.issues.some((issue) => issue.code === 'formal-overflow'), false);
  assert.equal(disabled.issues.some((issue) => issue.code === 'formal-summary'), false);
  assert.equal(disabled.level, 'ok');
});

test('audit 同一时间多条 class 只报一个 formal-duplicate', () => {
  const result = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'c1', name: '第一节上课', time: '08:00', type: 'class' }),
        schedule({ id: 'c2', name: '第一节上课（重复）', time: '08:00', type: 'class' }),
      ],
    }),
  );

  assert.equal(result.issues.filter((issue) => issue.code === 'formal-duplicate').length, 1);
  assert.equal(result.issues.filter((issue) => issue.code === 'duplicate-time').length, 1);
});

test('audit 正常状态返回 ok，相邻 1 分钟不报问题', () => {
  const result = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'c1', name: '第一节课', time: '08:00', type: 'class' }),
        schedule({ id: 'b1', name: '第一节课下课', time: '08:45', type: 'break', bellId: 'builtin-break' }),
      ],
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.level, 'ok');
  assert.deepEqual(result.counts, { error: 0, warn: 0, info: 1 });
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'formal-summary');
  assert.equal(result.issues[0].level, 'info');

  // 08:00 与 08:01 两条日程：不构成同一时间，也不检查亚分钟间隔
  const adjacent = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'n1', name: '提示一', time: '08:00', type: 'notice', bellId: 'builtin-notice' }),
        schedule({ id: 'n2', name: '提示二', time: '08:01', type: 'notice', bellId: 'builtin-notice' }),
      ],
    }),
  );
  assert.equal(adjacent.ok, true);
  assert.equal(adjacent.counts.warn, 0);
});

test('audit 统计、排序与返回结构稳定，且容忍空状态', () => {
  const result = auditSchedules(
    makeState({
      schedules: [
        schedule({ id: 'miss', name: '缺铃日程', time: '09:00', bellId: 'bell-ghost' }),
        schedule({ id: 'c1', name: '上课', time: '08:00', type: 'class' }),
        schedule({ id: 'c2', name: '同刻下课', time: '08:00', type: 'break', bellId: 'builtin-break' }),
        schedule({ id: 'off', name: '停用', time: '10:00', enabled: false }),
      ],
    }),
  );

  // 1 error（缺铃）+ 1 warn（重复时间）+ 2 info（停用汇总、正式铃汇总）
  assert.deepEqual(result.counts, { error: 1, warn: 1, info: 2 });
  assert.equal(result.level, 'error');
  assert.equal(result.ok, false);

  const rank = { error: 0, warn: 1, info: 2 };
  for (let i = 1; i < result.issues.length; i += 1) {
    assert.ok(rank[result.issues[i - 1].level] <= rank[result.issues[i].level], 'issues 未按 error→warn→info 排序');
  }
  for (const issue of result.issues) {
    assert.ok(['error', 'warn', 'info'].includes(issue.level));
    assert.equal(typeof issue.code, 'string');
    assert.equal(typeof issue.message, 'string');
  }

  // 空状态不抛异常，结构稳定
  const empty = auditSchedules(null);
  assert.equal(empty.ok, true);
  assert.equal(empty.level, 'ok');
  assert.deepEqual(empty.counts, { error: 0, warn: 0, info: 1 });
  assert.equal(empty.issues[0].code, 'formal-summary');
});
