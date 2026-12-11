/**
 * 核心逻辑单测：调度器 + 状态归一化
 * 运行：node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDayPlan,
  dateKey,
  dueItems,
  markFired,
  minutesToTime,
  nextOccurrences,
  parseTimeToMinutes,
  pruneFired,
  shiftTime,
  todayPlan,
  weekdayOf,
} from '../src/core/scheduler.js';
import {
  buildTemplateSchedules,
  createState,
  normalizeState,
  toClientState,
  WEEKDAY_LABELS,
} from '../src/core/state.js';
import { BUILTIN_BELLS } from '../src/core/catalog.js';

/* ------------------------------------------------------------------ */
/* 测试夹具                                                            */
/* ------------------------------------------------------------------ */

function makeState(overrides = {}) {
  const state = createState();
  // 旧用例默认关闭「正式铃」派生，保持基础调度的预期稳定；正式铃单独用 makeFormalState 测
  state.settings.formalBell.enabled = false;
  state.schedules = [
    {
      id: 'sched-class',
      name: '第一节课',
      time: '08:00',
      days: [1, 2, 3, 4, 5],
      bellId: 'builtin-class',
      type: 'class',
      enabled: true,
      targets: ['all'],
      volume: null,
      remark: '',
    },
    {
      id: 'sched-break',
      name: '第一节课下课',
      time: '08:45',
      days: [1, 2, 3, 4, 5],
      bellId: 'builtin-break',
      type: 'break',
      enabled: true,
      targets: ['all'],
      volume: null,
      remark: '',
    },
    {
      id: 'sched-off',
      name: '停用日程',
      time: '09:00',
      days: [1, 2, 3, 4, 5],
      bellId: 'builtin-notice',
      type: 'notice',
      enabled: false,
      targets: ['all'],
      volume: null,
      remark: '',
    },
  ];
  state.speakers = [
    {
      id: 'spk-a',
      name: '走廊音箱',
      protocol: 'dlna',
      host: '192.168.1.20',
      port: 9999,
      enabled: true,
      volume: null,
    },
  ];
  Object.assign(state, overrides);
  return state;
}

/** 2026-12-10 是周四 */
const THU = (h = 8, m = 0, s = 0) => new Date(2026, 11, 10, h, m, s, 0);
/** 2026-12-12 是周六 */
const SAT = (h = 8, m = 0) => new Date(2026, 11, 12, h, m, 0, 0);

/** 本地日期键（测试用，动态避免时间漂移） */
function keyOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`;
}
function todayKey() {
  return keyOf(new Date());
}
function futureKey() {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  return keyOf(d);
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

test('日期与时间基础函数', () => {
  assert.equal(weekdayOf(THU()), 4);
  assert.equal(WEEKDAY_LABELS[4], '周四');
  assert.equal(weekdayOf(SAT()), 6);
  assert.equal(weekdayOf(new Date(2026, 11, 13)), 7); // 周日
  assert.equal(dateKey(THU()), '2026-12-10');
  assert.equal(parseTimeToMinutes('08:05'), 485);
  assert.equal(parseTimeToMinutes('8:5'), 485);
  assert.equal(parseTimeToMinutes('24:00'), null);
  assert.equal(parseTimeToMinutes('abc'), null);
  assert.equal(minutesToTime(485), '08:05');
});

test('时间平移：正常 / 越界', () => {
  assert.equal(shiftTime('08:00', 10), '08:10');
  assert.equal(shiftTime('08:05', -10), '07:55');
  assert.equal(shiftTime('00:05', -10), null);
  assert.equal(shiftTime('23:55', 10), null);
});

/* ------------------------------------------------------------------ */
/* 日历语义                                                            */
/* ------------------------------------------------------------------ */

test('工作日执行常规铃声', () => {
  const state = makeState();
  const plan = buildDayPlan(state, THU());
  assert.equal(plan.dayType, 'school');
  const names = plan.items.map((i) => i.name);
  assert.deepEqual(names, ['第一节课', '第一节课下课', '停用日程']);
  assert.equal(plan.items[2].enabled, false);
});

test('每天响铃：周末照常执行（日程勾选了周末）', () => {
  const state = makeState();
  for (const schedule of state.schedules) schedule.days = [1, 2, 3, 4, 5, 6, 7];
  const plan = buildDayPlan(state, SAT());
  assert.equal(plan.dayType, 'school');
  const names = plan.items.map((i) => i.name);
  assert.deepEqual(names, ['第一节课', '第一节课下课', '停用日程']);
});

test('日程按自己的星期执行：只勾工作日时周末不响', () => {
  const state = makeState(); // 默认 days = 周一至周五
  const plan = buildDayPlan(state, SAT());
  assert.equal(plan.dayType, 'school');
  assert.deepEqual(plan.items, []);
});

test('假日覆盖：常规不执行，额外铃声执行', () => {
  const state = makeState();
  state.calendar.overrides = [
    {
      date: '2026-12-10',
      kind: 'holiday',
      name: '校庆',
      skip: [],
      extra: [{ time: '10:00', bellId: 'builtin-notice', name: '校庆提示', targets: ['all'] }],
    },
  ];
  const plan = buildDayPlan(state, THU());
  assert.equal(plan.dayType, 'holiday');
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].name, '校庆提示');
  assert.equal(plan.items[0].key, 'override:2026-12-10:0');
  assert.ok(plan.notes.some((n) => n.includes('校庆')));
});

test('停铃日：当天完全不响铃（日程勾了周末也不响）', () => {
  const state = makeState();
  for (const schedule of state.schedules) schedule.days = [1, 2, 3, 4, 5, 6, 7];
  state.calendar.overrides = [{ date: '2026-12-12', kind: 'holiday', name: '校庆停铃', skip: [], extra: [] }];
  const plan = buildDayPlan(state, SAT());
  assert.equal(plan.dayType, 'holiday');
  assert.deepEqual(plan.items, []);
  assert.ok(plan.notes.some((n) => n.includes('校庆停铃')));
});

test('自定义覆盖：跳过指定日程并追加临时铃声', () => {
  const state = makeState();
  state.calendar.overrides = [
    {
      date: '2026-12-10',
      kind: 'custom',
      name: '期末考试',
      skip: ['sched-break'],
      extra: [{ time: '09:00', bellId: 'builtin-pre', name: '考试开始', targets: ['all'] }],
    },
  ];
  const plan = buildDayPlan(state, THU());
  const names = plan.items.map((i) => i.name);
  assert.deepEqual(names, ['第一节课', '考试开始', '停用日程']);
  assert.equal(plan.override.name, '期末考试');
});

/* ------------------------------------------------------------------ */
/* 到点判定与去重                                                      */
/* ------------------------------------------------------------------ */

test('到点判定：准点 / 宽限补播 / 超出宽限 / 提前', () => {
  const state = makeState();
  assert.equal(dueItems(state, THU(8, 0, 0)).length, 1);
  assert.equal(dueItems(state, THU(8, 1, 20)).length, 1);
  assert.equal(dueItems(state, THU(8, 1, 20))[0].late, true);
  assert.equal(dueItems(state, THU(8, 1, 31)).length, 0);
  assert.equal(dueItems(state, THU(7, 59, 59)).length, 0);
});

test('触发后当天不再重复（fired 去重）', () => {
  const state = makeState();
  const due = dueItems(state, THU(8, 0, 0));
  assert.equal(due.length, 1);
  markFired(state, due[0].date, due[0].key);
  assert.equal(dueItems(state, THU(8, 0, 0)).length, 0);
  assert.equal(dueItems(state, THU(8, 1, 0)).length, 0);
  assert.deepEqual(state.runtime.fired['2026-12-10'], ['schedule:sched-class']);
});

test('停用日程不会被触发', () => {
  const state = makeState();
  assert.equal(dueItems(state, THU(9, 0, 0)).length, 0);
});

test('fired 记录裁剪到最近 14 天', () => {
  const state = makeState();
  state.runtime.fired = {
    '2025-01-01': ['schedule:old'],
    '2026-12-09': ['schedule:yesterday'],
    '2026-12-10': ['schedule:today'],
  };
  pruneFired(state, '2026-12-10');
  assert.equal(state.runtime.fired['2025-01-01'], undefined);
  assert.ok(state.runtime.fired['2026-12-09']);
  assert.ok(state.runtime.fired['2026-12-10']);
});

/* ------------------------------------------------------------------ */
/* 下次铃声                                                            */
/* ------------------------------------------------------------------ */

test('下次铃声：跳过当日已触发与已过去，跨天跳过周末', () => {
  const state = makeState();
  markFired(state, '2026-12-10', 'schedule:sched-class');

  const afterClass = nextOccurrences(state, THU(8, 0, 5), 1)[0];
  assert.equal(afterClass.name, '第一节课下课');
  assert.equal(afterClass.atMs > THU(8, 0, 5).getTime(), true);

  // 周五最后一节课之后 → 下一条应为周一 08:00（跳过周六周日）
  const friday = new Date(2026, 11, 11, 18, 0, 0);
  const next = nextOccurrences(state, friday, 1)[0];
  assert.equal(next.name, '第一节课');
  assert.equal(next.date, '2026-12-14');
  assert.equal(next.weekdayLabel, '周一');
});

test('下次铃声：每天响铃时周六也能命中', () => {
  const state = makeState();
  for (const schedule of state.schedules) schedule.days = [1, 2, 3, 4, 5, 6, 7];
  const friday = new Date(2026, 11, 11, 18, 0, 0);
  const next = nextOccurrences(state, friday, 1)[0];
  assert.equal(next.date, '2026-12-12');
  assert.equal(next.name, '第一节课');
});

test('nextOccurrences 返回完整字段且 limit 生效', () => {
  const state = makeState();
  const list = nextOccurrences(state, THU(7, 0, 0), 5);
  assert.equal(list.length, 5);
  for (const item of list) {
    assert.ok(item.key.startsWith('schedule:'));
    assert.equal(typeof item.atMs, 'number');
    assert.ok(item.inMs > 0);
    assert.ok(item.bellName.length > 0);
  }
});

test('今日计划包含统计信息', () => {
  const state = makeState();
  const plan = todayPlan(state, THU(8, 30, 0));
  assert.equal(plan.nowMinutes, 510);
  assert.equal(plan.totalEnabled, 2);
  assert.equal(plan.firedCount, 0);
});

/* ------------------------------------------------------------------ */
/* 状态归一化                                                          */
/* ------------------------------------------------------------------ */

test('normalizeState 修复非法数据', () => {
  const raw = {
    settings: { schoolName: 123, defaultVolume: 999, pinHash: 'x'.repeat(64), dryRun: 'yes' },
    bells: [
      { id: 'builtin-class', name: '我的上课铃' },
      { id: 'bell-custom', name: '自定义', kind: 'upload', file: 'upload-a.mp3', durationMs: 1000 },
      { id: 'bell-bad', kind: 'upload', file: '../etc/passwd' },
    ],
    speakers: [{ id: 'spk-a', name: '音箱', host: '192.168.1.9', port: '9999', enabled: 1 }],
    schedules: [
      { id: 's1', name: '正常', time: '8:0', days: [5, 1, 1, 9], bellId: 'builtin-class', targets: ['all'] },
      { id: 's2', name: '非法时间', time: '25:00' },
      { id: 's3', name: '坏铃声', time: '09:00', bellId: 'not-exist', type: 'class' },
      { id: 's4', name: '坏目标', time: '10:00', bellId: 'builtin-notice', targets: ['spk-zzz'] },
    ],
    calendar: {
      termStart: '2026-02-30',
      overrides: [{ date: '2026-05-01', kind: 'holiday', skip: ['s9'], extra: [{ time: '10:00', bellId: 'builtin-notice' }] }],
    },
    logs: [{ at: '2026-12-10T00:00:00.000Z', title: 'x', result: 'bad' }],
    runtime: { fired: { bad: [], [todayKey()]: ['schedule:s1'], [futureKey()]: ['x'] } },
  };
  const state = normalizeState(raw, BUILTIN_BELLS.map((b) => ({ id: b.id, name: b.name, kind: 'builtin', durationMs: b.durationMs, wav: b.wav, mp3: b.mp3 })));

  assert.equal(state.settings.schoolName, '示范学校'); // 非法类型回落
  assert.equal(state.settings.defaultVolume, 100); // 越界收敛
  assert.equal(state.settings.dryRun, false);
  assert.equal(state.bells.find((b) => b.id === 'builtin-class').name, '我的上课铃');
  assert.ok(state.bells.some((b) => b.id === 'bell-custom'));
  assert.ok(!state.bells.some((b) => b.id === 'bell-bad')); // 目录穿越被拒
  assert.equal(state.speakers[0].port, 9999);
  assert.equal(state.speakers[0].enabled, true);
  assert.equal(state.schedules.length, 3); // s2 时间非法被丢弃
  assert.deepEqual(state.schedules.find((s) => s.id === 's1').days, [1, 5]);
  assert.equal(state.schedules.find((s) => s.id === 's3').bellId, 'builtin-class'); // 按类型回填
  assert.deepEqual(state.schedules.find((s) => s.id === 's4').targets, ['all']);
  assert.equal(state.calendar.termStart, ''); // 非法日期
  assert.deepEqual(state.calendar.overrides[0].skip, []);
  assert.equal(state.calendar.overrides[0].extra[0].bellId, 'builtin-notice');
  assert.equal(state.logs[0].result, 'ok');
  assert.deepEqual(Object.keys(state.runtime.fired).sort(), [todayKey()]);
  assert.equal(state.runtime.playing, null);
});

test('normalizeState：单条正式铃覆盖被归一化', () => {
  const state = normalizeState({
    schedules: [
      { id: 's1', name: 'A', time: '08:00', days: [1], formal: { enabled: false } },
      { id: 's2', name: 'B', time: '09:00', formal: { offsetMinutes: 99, bellId: 'no-such-bell', volume: 250 } },
      { id: 's3', name: 'C', time: '10:00', formal: {} },
    ],
  });
  const byId = Object.fromEntries(state.schedules.map((item) => [item.id, item]));
  assert.deepEqual(byId.s1.formal, { enabled: false });
  assert.deepEqual(byId.s2.formal, { offsetMinutes: 15 });
  assert.equal(byId.s3.formal, undefined);
});

test('toClientState 不泄露 pinHash 并附带 pinEnabled', () => {
  const state = createState();
  state.settings.pinHash = 'a'.repeat(64);
  const client = toClientState(state);
  assert.equal(client.settings.pinHash, undefined);
  assert.equal(client.settings.pinEnabled, true);
  assert.equal(client.runtime, undefined);
  assert.equal(typeof client.version, 'number');
});

test('模板生成：小学/初中/高中日程合法且铃声存在', () => {
  for (const key of ['primary', 'middle', 'high']) {
    const rows = buildTemplateSchedules(key);
    assert.ok(rows.length > 10);
    for (const row of rows) {
      assert.ok(parseTimeToMinutes(row.time) !== null);
      assert.ok(BUILTIN_BELLS.some((b) => b.id === row.bellId));
    }
    const state = normalizeState({ ...createState(), schedules: rows });
    assert.equal(state.schedules.length, rows.length);
  }
});

test('normalize 后版本与排序稳定', () => {
  const state = normalizeState({
    version: 7,
    schedules: [
      { id: 's1', name: 'B', time: '09:00', bellId: 'builtin-notice' },
      { id: 's2', name: 'A', time: '08:00', bellId: 'builtin-notice' },
    ],
  });
  assert.equal(state.version, 7);
  assert.deepEqual(state.schedules.map((s) => s.time), ['08:00', '09:00']);
});

/* ------------------------------------------------------------------ */
/* 正式铃：上课后自动派生                                              */
/* ------------------------------------------------------------------ */

/** 打开正式铃的 makeState（默认 2 分钟偏移） */
function makeFormalState(formalBell = {}) {
  const state = makeState();
  state.settings.formalBell = { enabled: true, offsetMinutes: 2, bellId: 'builtin-formal', volume: null, ...formalBell };
  return state;
}

test('正式铃：默认在上课后 2 分钟派生一条', () => {
  const plan = buildDayPlan(makeFormalState(), THU());
  const formal = plan.items.filter((i) => i.source === 'formal');
  assert.equal(formal.length, 1);
  assert.equal(formal[0].time, '08:02');
  assert.equal(formal[0].name, '第一节课正式铃');
  assert.equal(formal[0].bellId, 'builtin-formal');
  assert.equal(formal[0].type, 'formal');
  assert.equal(formal[0].key, 'formal:sched-class');
  assert.equal(formal[0].scheduleId, 'sched-class');
  assert.deepEqual(formal[0].targets, ['all']);
  assert.equal(plan.formal.enabled, true);
  assert.equal(plan.formal.count, 1);
  assert.deepEqual(plan.formal.skipped, []);
});

test('正式铃：偏移分钟可配置，默认沿用所属日程音量', () => {
  const state = makeFormalState({ offsetMinutes: 5 });
  state.schedules[0].volume = 72;
  const plan = buildDayPlan(state, THU());
  const formal = plan.items.find((i) => i.source === 'formal');
  assert.equal(formal.time, '08:05');
  assert.equal(formal.minutes, 8 * 60 + 5);
  assert.equal(formal.volume, 72);
});

test('正式铃：单条日程可关闭（只让部分上课日程响正式铃）', () => {
  const state = makeFormalState();
  state.schedules[0].formal = { enabled: false };
  const plan = buildDayPlan(state, THU());
  assert.equal(plan.items.filter((i) => i.source === 'formal').length, 0);
  assert.equal(plan.formal.count, 0);
  assert.ok(plan.formal.skipped.some((item) => item.scheduleId === 'sched-class' && item.reason.includes('关闭')));
});

test('正式铃：单条日程可覆盖延后/铃声/音量', () => {
  const state = makeFormalState();
  state.schedules.push({
    id: 'sched-class2',
    name: '第二节上课',
    time: '09:00',
    days: [1, 2, 3, 4, 5],
    bellId: 'builtin-class',
    type: 'class',
    enabled: true,
    targets: ['all'],
    volume: null,
    remark: '',
  });
  state.schedules[0].formal = { offsetMinutes: 5, bellId: 'builtin-notice', volume: 30 };
  const plan = buildDayPlan(state, THU());
  const formal = plan.items.find((item) => item.source === 'formal');
  assert.equal(formal.time, '08:05');
  assert.equal(formal.bellId, 'builtin-notice');
  assert.equal(formal.volume, 30);
  // 其它上课日程仍用全局设置
  const other = plan.items.filter((item) => item.source === 'formal' && item.scheduleId !== 'sched-class');
  for (const item of other) {
    assert.equal(item.bellId, 'builtin-formal');
    assert.equal(item.volume, null);
  }
});

test('正式铃：关闭开关后不再派生', () => {
  const plan = buildDayPlan(makeFormalState({ enabled: false }), THU());
  assert.equal(plan.items.filter((i) => i.source === 'formal').length, 0);
  assert.equal(plan.formal.enabled, false);
});

test('正式铃：停用的上课日程不派生', () => {
  const state = makeFormalState();
  state.schedules[0].enabled = false;
  const plan = buildDayPlan(state, THU());
  assert.equal(plan.items.filter((i) => i.source === 'formal').length, 0);
});

test('正式铃：与其它日程撞同一分钟时跳过并记录原因', () => {
  const state = makeFormalState();
  state.schedules.push({
    id: 'sched-other',
    name: '临时通知',
    time: '08:02',
    days: [1, 2, 3, 4, 5],
    bellId: 'builtin-notice',
    type: 'notice',
    enabled: true,
    targets: ['all'],
    volume: null,
    remark: '',
  });
  const plan = buildDayPlan(state, THU());
  assert.equal(plan.formal.count, 0);
  assert.equal(plan.formal.skipped.length, 1);
  assert.equal(plan.formal.skipped[0].scheduleId, 'sched-class');
  assert.ok(plan.formal.skipped[0].reason.includes('相同'));
});

test('正式铃：到点会触发，且用独立的 fired key 去重', () => {
  const state = makeFormalState();
  const due = dueItems(state, THU(8, 2, 0));
  assert.equal(due.length, 1);
  assert.equal(due[0].key, 'formal:sched-class');
  assert.equal(due[0].bellId, 'builtin-formal');
  markFired(state, due[0].date, due[0].key);
  assert.equal(dueItems(state, THU(8, 2, 0)).length, 0);
  // 上课铃本身照常触发
  assert.equal(dueItems(state, THU(8, 0, 0)).length, 1);
});

test('正式铃：加上偏移超出 23:59 时跳过并记录', () => {
  const state = makeFormalState();
  state.schedules[0].time = '23:58';
  const plan = buildDayPlan(state, THU());
  const formal = plan.items.filter((i) => i.source === 'formal');
  assert.equal(formal.length, 0);
  assert.equal(plan.formal.skipped.length, 1);
  assert.ok(plan.formal.skipped[0].reason.includes('超'));
});

test('正式铃设置：normalize 保留合法值、铃声缺失时回退', () => {
  const state = normalizeState({
    schedules: [],
    settings: { formalBell: { enabled: true, offsetMinutes: 3, bellId: 'not-exist', volume: 40 } },
  });
  assert.equal(state.settings.formalBell.enabled, true);
  assert.equal(state.settings.formalBell.offsetMinutes, 3);
  assert.equal(state.settings.formalBell.volume, 40);
  assert.ok(BUILTIN_BELLS.some((b) => b.id === state.settings.formalBell.bellId));
  assert.equal(normalizeState({}).settings.formalBell.enabled, true);
  assert.equal(normalizeState({}).settings.formalBell.offsetMinutes, 2);
});
