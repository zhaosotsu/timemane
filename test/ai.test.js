/**
 * AI 调整模块单元测试（node --test + node:assert/strict）。
 * 覆盖：本地规则解析、操作校验/预览/应用、AI 服务（大模型成功与回退、apply/undo、Key 持久化）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseLocal } from '../src/ai/local-parser.js';
import {
  OPERATIONS_DOC,
  applyOperations,
  previewOperations,
  validateOperations,
} from '../src/ai/operations.js';
import { SYSTEM_PROMPT, buildStateSummary, createAiService, describeAiError } from '../src/ai/service.js';

/* ------------------------------------------------------------------ */
/* 测试夹具                                                            */
/* ------------------------------------------------------------------ */

/** 构造一份最小可用状态（与 core/state.js 结构一致） */
function createState() {
  return {
    schemaVersion: 1,
    version: 1,
    updatedAt: '2026-12-11T00:00:00.000Z',
    settings: {
      schoolName: '示范学校',
      defaultVolume: 60,
      muteAll: false,
      dryRun: false,
      localFallback: true,
      formalBell: { enabled: true, offsetMinutes: 2, bellId: 'builtin-formal', volume: null },
      ai: { enabled: false, baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
      timetable: { config: null, appliedAt: '' },
    },
    bells: [
      { id: 'builtin-class', name: '上课铃', kind: 'builtin', durationMs: 4600 },
      { id: 'builtin-break', name: '下课铃', kind: 'builtin', durationMs: 3000 },
      { id: 'builtin-formal', name: '正式铃', kind: 'builtin', durationMs: 2000 },
    ],
    speakers: [],
    schedules: [
      { id: 'sched-1', name: '第一节上课', time: '08:00', days: [1, 2, 3, 4, 5], bellId: 'builtin-class', type: 'class', enabled: true, targets: ['all'], volume: null, remark: '' },
      { id: 'sched-2', name: '第一节下课', time: '08:45', days: [1, 2, 3, 4, 5], bellId: 'builtin-break', type: 'break', enabled: true, targets: ['all'], volume: null, remark: '' },
      { id: 'sched-3', name: '第二节上课', time: '08:55', days: [1, 2, 3, 4, 5], bellId: 'builtin-class', type: 'class', enabled: true, targets: ['all'], volume: null, remark: '' },
      { id: 'sched-4', name: '第二节下课', time: '09:40', days: [1, 2, 3, 4, 5], bellId: 'builtin-break', type: 'break', enabled: true, targets: ['all'], volume: null, remark: '' },
      { id: 'sched-5', name: '第三节上课', time: '09:50', days: [1, 2, 3, 4, 5], bellId: 'builtin-class', type: 'class', enabled: true, targets: ['all'], volume: null, remark: '' },
      { id: 'sched-6', name: '午餐', time: '12:00', days: [1, 2, 3, 4, 5], bellId: 'builtin-break', type: 'lunch', enabled: true, targets: ['all'], volume: null, remark: '' },
    ],
    calendar: { termStart: '', termEnd: '', overrides: [] },
    logs: [],
  };
}

/** 测试用假 store：深拷贝 + update 原地修改语义 */
function createFakeStore(seed) {
  let state = structuredClone(seed);
  const subscribers = new Set();
  return {
    get state() {
      return state;
    },
    update(mutator, meta = {}) {
      const draft = structuredClone(state);
      mutator(draft);
      state = draft;
      for (const subscriber of subscribers) subscriber(state, meta);
      return { state };
    },
    commit(meta = {}) {
      return this.update(() => undefined, meta).state;
    },
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
  };
}

/** 临时 dataDir，测试结束自动清理 */
function makeDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timemane-ai-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function silentLogger() {
  return { info() {}, warn() {} };
}

/** 假 fetch：返回指定的 JSON 响应 */
function fakeJsonFetch(payload, capture) {
  return async (url, init = {}) => {
    if (capture) {
      capture.url = url;
      capture.init = init;
      capture.body = init.body ? JSON.parse(init.body) : null;
    }
    return {
      ok: true,
      status: 200,
      json: async () => payload,
    };
  };
}

/* ------------------------------------------------------------------ */
/* local-parser                                                        */
/* ------------------------------------------------------------------ */

test('local-parser：整体顺延 5 分钟', () => {
  const state = createState();
  const result = parseLocal('把所有铃声整体顺延5分钟', state);
  assert.equal(result.ok, true);
  assert.equal(result.operations.length, 1);
  assert.deepEqual(result.operations[0], { op: 'shift', minutes: 5 });
  assert.match(result.summary, /顺延 5 分钟/);
});

test('local-parser：提前 10 分钟（分钟数为负）', () => {
  const state = createState();
  const result = parseLocal('提前10分钟', state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.operations[0], { op: 'shift', minutes: -10 });
  assert.match(result.summary, /提前 10 分钟/);
});

test('local-parser：第X节平移只影响该节', () => {
  const state = createState();
  const result = parseLocal('把第三节提前5分钟', state);
  assert.equal(result.ok, true);
  const operation = result.operations[0];
  assert.equal(operation.op, 'shift');
  assert.equal(operation.minutes, -5);
  assert.deepEqual(operation.scope, { ids: ['sched-5'] });
});

test('local-parser：把名称改成时间', () => {
  const state = createState();
  const result = parseLocal('把第二节上课改成9:05', state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.operations[0], { op: 'setTime', id: 'sched-3', time: '09:05' });
});

test('local-parser：明天停铃（固定 now）', () => {
  const state = createState();
  const now = new Date(2026, 11, 11, 10, 30, 0); // 2026-12-11 本地时间
  const result = parseLocal('明天放假', state, { now });
  assert.equal(result.ok, true);
  assert.deepEqual(result.operations[0], {
    op: 'muteDay',
    date: '2026-12-12',
    name: '放假',
  });
  const notRing = parseLocal('明天不要响铃', state, { now });
  assert.equal(notRing.operations[0].op, 'muteDay');
  assert.equal(notRing.operations[0].date, '2026-12-12');
  const restore = parseLocal('明天恢复响铃', state, { now });
  assert.deepEqual(restore.operations[0], { op: 'unmuteDay', date: '2026-12-12' });
});

test('local-parser：每天响铃 / 只在工作日响铃', () => {
  const state = createState();
  const everyDay = parseLocal('改成每天响铃', state);
  assert.equal(everyDay.ok, true);
  assert.equal(everyDay.operations[0].op, 'setDays');
  assert.deepEqual(everyDay.operations[0].days, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(everyDay.operations[0].ids.length, state.schedules.length);
  const weekday = parseLocal('只在工作日响铃', state);
  assert.deepEqual(weekday.operations[0].days, [1, 2, 3, 4, 5]);
});

test('local-parser：课间改成 10 分钟（有 timetable.config 时生成 regenerate）', () => {
  const state = createState();
  state.settings.timetable.config = { periodMinutes: 45, breakMinutes: 5 };
  const result = parseLocal('课间改成10分钟', state);
  assert.equal(result.ok, true);
  assert.equal(result.operations[0].op, 'regenerateTimetable');
  assert.equal(result.operations[0].mode, 'replace');
  assert.equal(result.operations[0].config.breakMinutes, 10);
  assert.equal(result.operations[0].config.periodMinutes, 45);
});

test('local-parser：每节课改成 40 分钟', () => {
  const state = createState();
  state.settings.timetable.config = { periodMinutes: 45, breakMinutes: 10 };
  const result = parseLocal('每节课改成40分钟', state);
  assert.equal(result.ok, true);
  assert.equal(result.operations[0].op, 'regenerateTimetable');
  assert.equal(result.operations[0].config.periodMinutes, 40);
  assert.equal(result.operations[0].config.breakMinutes, 10);
});

test('local-parser：没有 timetable.config 时提示先生成整份作息', () => {
  const state = createState();
  const result = parseLocal('课间改成10分钟', state);
  assert.equal(result.ok, false);
  assert.match(result.message, /先按节次生成/);
});

test('local-parser：打开正式铃', () => {
  const state = createState();
  state.settings.formalBell.enabled = false;
  const result = parseLocal('打开正式铃', state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.operations[0], { op: 'formalBell', enabled: true });
});

test('local-parser：换铃声（日程名 + 铃声名包含匹配）', () => {
  const state = createState();
  const result = parseLocal('把第一节上课换成下课铃', state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.operations[0], {
    op: 'setBell',
    ids: ['sched-1'],
    bellId: 'builtin-break',
  });
});

test('local-parser：整体音量调到 50', () => {
  const state = createState();
  const result = parseLocal('整体音量调到50', state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.operations[0], {
    op: 'setVolume',
    ids: state.schedules.map((schedule) => schedule.id),
    volume: 50,
  });
});

test('local-parser：无法识别返回 ok:false 与提示', () => {
  const state = createState();
  const result = parseLocal('今天天气不错', state);
  assert.equal(result.ok, false);
  assert.deepEqual(result.operations, []);
  assert.match(result.message, /可试试/);
});

test('local-parser：空指令返回 ok:false', () => {
  const result = parseLocal('   ', createState());
  assert.equal(result.ok, false);
  assert.equal(result.operations.length, 0);
});

/* ------------------------------------------------------------------ */
/* operations                                                          */
/* ------------------------------------------------------------------ */

test('operations：OPERATIONS_DOC 覆盖关键操作与规则', () => {
  assert.match(OPERATIONS_DOC, /"op":"shift"/);
  assert.match(OPERATIONS_DOC, /"op":"regenerateTimetable"/);
  assert.match(OPERATIONS_DOC, /"op":"setDays"/);
  assert.match(OPERATIONS_DOC, /"op":"muteDay"/);
  assert.match(OPERATIONS_DOC, /"op":"setScheduleFormal"/);
  assert.match(OPERATIONS_DOC, /不要臆造 id/);
});

test('operations：validate 拦截未知 op / 坏 id / 坏时间', () => {
  const state = createState();
  const unknown = validateOperations(state, [{ op: 'fly' }]);
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.length >= 1);

  const badId = validateOperations(state, [{ op: 'setTime', id: 'sched-not-exist', time: '08:00' }]);
  assert.equal(badId.ok, false);
  assert.match(badId.errors.join('\n'), /不存在/);

  const badTime = validateOperations(state, [{ op: 'setTime', id: 'sched-1', time: '25:99' }]);
  assert.equal(badTime.ok, false);
  assert.match(badTime.errors.join('\n'), /时间不合法/);

  const badBell = validateOperations(state, [{ op: 'setBell', ids: ['sched-1'], bellId: 'bell-nope' }]);
  assert.equal(badBell.ok, false);

  const ok = validateOperations(state, [{ op: 'shift', minutes: 5 }]);
  assert.deepEqual(ok, { ok: true, errors: [] });
});

test('operations：setScheduleFormal 单条正式铃覆盖与恢复', () => {
  const state = createState();
  const draft = structuredClone(state);
  const scheduleId = draft.schedules[0].id;

  const off = applyOperations(draft, [{ op: 'setScheduleFormal', ids: [scheduleId], enabled: false }]);
  assert.equal(off.ok, true);
  assert.deepEqual(draft.schedules[0].formal, { enabled: false });

  const custom = applyOperations(draft, [{
    op: 'setScheduleFormal',
    ids: [scheduleId],
    enabled: true,
    offsetMinutes: 5,
    bellId: 'builtin-formal',
    volume: 30,
  }]);
  assert.equal(custom.ok, true);
  assert.deepEqual(draft.schedules[0].formal, { offsetMinutes: 5, bellId: 'builtin-formal', volume: 30 });

  const reset = applyOperations(draft, [{
    op: 'setScheduleFormal',
    ids: [scheduleId],
    enabled: true,
    offsetMinutes: null,
    bellId: null,
    volume: null,
  }]);
  assert.equal(reset.ok, true);
  assert.equal(draft.schedules[0].formal, undefined);

  assert.equal(validateOperations(state, [{ op: 'setScheduleFormal', ids: ['sched-nope'], enabled: false }]).ok, false);
  assert.equal(validateOperations(state, [{ op: 'setScheduleFormal', ids: [scheduleId], offsetMinutes: 99 }]).ok, false);
  assert.equal(validateOperations(state, [{ op: 'setScheduleFormal', ids: [scheduleId], bellId: 'bell-nope' }]).ok, false);
  assert.equal(validateOperations(state, [{ op: 'setScheduleFormal', ids: [scheduleId], enabled: false }]).ok, true);
});

test('operations：preview 不修改 state，且给出 diff/summary', () => {
  const state = createState();
  const snapshot = JSON.stringify(state);
  const result = previewOperations(state, [
    { op: 'shift', minutes: 5, scope: { ids: ['sched-1'] } },
    { op: 'calendar', date: '2026-12-12', kind: 'holiday', name: '临时放假' },
    { op: 'addSchedule', schedule: { name: '眼保健操', time: '10:10', type: 'activity' } },
  ]);
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(state), snapshot, 'preview 不得修改原 state');
  assert.equal(result.diff.updated.length, 1);
  assert.equal(result.diff.updated[0].id, 'sched-1');
  assert.equal(result.diff.updated[0].before.time, '08:00');
  assert.equal(result.diff.updated[0].after.time, '08:05');
  assert.equal(result.diff.calendar.length, 1);
  assert.equal(result.diff.added.length, 1);
  assert.ok(result.summary.length > 0);
});

test('operations：preview 校验失败时 ok:false 且不产生 diff', () => {
  const state = createState();
  const result = previewOperations(state, [{ op: 'shift', minutes: 5, scope: { ids: ['nope'] } }]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length >= 1);
  assert.deepEqual(result.diff, { added: [], updated: [], removed: [], calendar: [], settings: [] });
});

test('operations：applyOperations 平移 / 放假 / 删除', () => {
  const original = createState();
  const draft = structuredClone(original);

  const shifted = applyOperations(draft, [{ op: 'shift', minutes: 5 }]);
  assert.equal(shifted.ok, true);
  assert.ok(shifted.appliedCount > 0);
  assert.equal(draft.schedules.find((item) => item.id === 'sched-1').time, '08:05');
  assert.equal(original.schedules.find((item) => item.id === 'sched-1').time, '08:00');

  const holiday = applyOperations(draft, [
    { op: 'calendar', date: '2026-12-12', kind: 'holiday', name: '下雪' },
  ]);
  assert.equal(holiday.ok, true);
  assert.equal(draft.calendar.overrides.length, 1);
  assert.equal(draft.calendar.overrides[0].date, '2026-12-12');
  assert.equal(draft.calendar.overrides[0].kind, 'holiday');

  const deleted = applyOperations(draft, [{ op: 'delete', ids: ['sched-6'] }]);
  assert.equal(deleted.ok, true);
  assert.equal(draft.schedules.some((item) => item.id === 'sched-6'), false);

  // 校验失败时整体不应用
  const invalid = applyOperations(draft, [
    { op: 'shift', minutes: 5, scope: { ids: ['sched-1'] } },
    { op: 'setTime', id: 'sched-nope', time: '09:00' },
  ]);
  assert.equal(invalid.ok, false);
  assert.equal(draft.schedules.find((item) => item.id === 'sched-1').time, '08:05');
});

test('operations：applyOperations 越界平移丢弃并 warning', () => {
  const state = createState();
  state.schedules[0].time = '00:02';
  const draft = structuredClone(state);
  const result = applyOperations(draft, [{ op: 'shift', minutes: -5, scope: { ids: ['sched-1'] } }]);
  assert.equal(result.ok, true);
  assert.equal(draft.schedules.find((item) => item.id === 'sched-1').time, '00:02');
  assert.ok(result.warnings.some((message) => message.includes('超出当天范围')));
});

test('operations：setDays 改星期、muteDay/unmuteDay 停铃与恢复', () => {
  const state = createState();
  const draft = structuredClone(state);

  const days = applyOperations(draft, [{ op: 'setDays', ids: ['sched-1'], days: [1, 2, 3, 4, 5, 6, 7] }]);
  assert.equal(days.ok, true);
  assert.deepEqual(draft.schedules.find((item) => item.id === 'sched-1').days, [1, 2, 3, 4, 5, 6, 7]);

  const empty = applyOperations(draft, [{ op: 'setDays', ids: ['sched-1'], days: [] }]);
  assert.equal(empty.ok, true);
  assert.deepEqual(draft.schedules.find((item) => item.id === 'sched-1').days, [1, 2, 3, 4, 5, 6, 7], '空数组等价于每天');

  const mute = applyOperations(draft, [{ op: 'muteDay', date: '2026-12-12', name: '校庆' }]);
  assert.equal(mute.ok, true);
  assert.equal(draft.calendar.overrides.length, 1);
  assert.equal(draft.calendar.overrides[0].kind, 'holiday');
  assert.equal(draft.calendar.overrides[0].name, '校庆');

  const unmute = applyOperations(draft, [{ op: 'unmuteDay', date: '2026-12-12' }]);
  assert.equal(unmute.ok, true);
  assert.equal(draft.calendar.overrides.length, 0);

  assert.equal(validateOperations(state, [{ op: 'setDays', ids: ['sched-1'], days: [9] }]).ok, false);
  assert.equal(validateOperations(state, [{ op: 'setDays', ids: ['nope'], days: [1] }]).ok, false);
  assert.equal(validateOperations(state, [{ op: 'muteDay', date: '2026-13-40' }]).ok, false);
  assert.equal(validateOperations(state, [{ op: 'muteDay', date: '2026-12-12' }]).ok, true);
});

test('operations：regenerateTimetable 调用真实的 timetable 生成器', async (t) => {
  let timetable = null;
  try {
    timetable = await import('../src/core/timetable.js');
  } catch {
    timetable = null;
  }
  if (!timetable || typeof timetable.generateTimetableRows !== 'function') {
    t.skip('src/core/timetable.js 尚未就绪');
    return;
  }

  const config = {
    periodMinutes: 40,
    breakMinutes: 5,
    morningPeriods: 2,
    afternoonPeriods: 0,
    eveningEnabled: false,
    activityEnabled: false,
    includeReading: false,
    includePreFirst: false,
  };
  const expected = timetable.generateTimetableRows(config);
  const draft = createState();
  const result = applyOperations(draft, [
    { op: 'regenerateTimetable', config, mode: 'replace' },
  ]);
  assert.equal(result.ok, true);
  assert.equal(draft.schedules.length, expected.rows.length);
  assert.deepEqual(
    draft.schedules.map((item) => item.time),
    expected.rows.map((row) => row.time),
  );
  assert.equal(draft.settings.timetable.config.periodMinutes, 40);
  assert.ok(draft.settings.timetable.appliedAt, '写入 appliedAt');

  // append 追加而非替换
  const appended = applyOperations(draft, [
    { op: 'regenerateTimetable', config, mode: 'append' },
  ]);
  assert.equal(appended.ok, true);
  assert.equal(draft.schedules.length, expected.rows.length * 2);
});

/* ------------------------------------------------------------------ */
/* service                                                             */
/* ------------------------------------------------------------------ */

test('service：LLM 成功解析（请求头/请求体正确）', async () => {
  const store = createFakeStore(createState());
  store.state.settings.ai = {
    enabled: true,
    baseUrl: 'https://api.example.test/v1',
    model: 'deepseek-chat',
  };
  const dataDir = makeDataDir(test);
  fs.writeFileSync(
    path.join(dataDir, 'ai.json'),
    JSON.stringify({ apiKey: 'sk-secret', baseUrl: 'https://api.example.test/v1', model: 'deepseek-chat' }),
    'utf8',
  );
  const capture = {};
  const fetchImpl = fakeJsonFetch(
    {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: '6 条日程整体顺延 5 分钟',
              operations: [{ op: 'shift', minutes: 5 }],
            }),
          },
        },
      ],
    },
    capture,
  );
  const service = createAiService({ store, dataDir, fetchImpl, logger: silentLogger() });
  const result = await service.parse('整体顺延5分钟');

  assert.equal(result.source, 'llm');
  assert.equal(result.ok, true);
  assert.equal(result.operations.length, 1);
  assert.equal(result.operations[0].op, 'shift');
  assert.equal(capture.url, 'https://api.example.test/v1/chat/completions');
  assert.equal(capture.init.headers.Authorization, 'Bearer sk-secret');
  assert.deepEqual(capture.body.response_format, { type: 'json_object' });
  assert.equal(capture.body.temperature, 0);
  assert.equal(capture.body.model, 'deepseek-chat');
  assert.equal(capture.body.messages[0].role, 'system');
  assert.match(capture.body.messages[1].content, /第一节上课/);
});

test('service：LLM 返回垃圾内容时回退本地解析', async () => {
  const store = createFakeStore(createState());
  store.state.settings.ai = { enabled: true, baseUrl: 'https://api.example.test', model: 'deepseek-chat' };
  const dataDir = makeDataDir(test);
  fs.writeFileSync(
    path.join(dataDir, 'ai.json'),
    JSON.stringify({ apiKey: 'sk-secret', baseUrl: 'https://api.example.test', model: 'deepseek-chat' }),
    'utf8',
  );
  const fetchImpl = fakeJsonFetch({
    choices: [{ message: { content: '抱歉，我无法理解这个请求' } }],
  });
  const service = createAiService({ store, dataDir, fetchImpl, logger: silentLogger() });
  const result = await service.parse('整体顺延5分钟');

  assert.equal(result.source, 'local');
  assert.equal(result.ok, true);
  assert.equal(result.operations[0].op, 'shift');
  assert.ok(result.warnings.some((message) => message.includes('已改用本地规则解析')));
});

test('service：网络异常时回退本地解析', async () => {
  const store = createFakeStore(createState());
  store.state.settings.ai = { enabled: true, baseUrl: 'https://api.example.test', model: 'deepseek-chat' };
  const dataDir = makeDataDir(test);
  fs.writeFileSync(
    path.join(dataDir, 'ai.json'),
    JSON.stringify({ apiKey: 'sk-secret', baseUrl: 'https://api.example.test', model: 'deepseek-chat' }),
    'utf8',
  );
  const fetchImpl = async () => {
    throw new Error('网络不可达');
  };
  const service = createAiService({ store, dataDir, fetchImpl, logger: silentLogger() });
  const result = await service.parse('提前10分钟');
  assert.equal(result.source, 'local');
  assert.equal(result.ok, true);
  assert.ok(result.warnings.join('\n').includes('网络不可达'));
});

test('service：未启用 AI 时直接本地解析', async () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('不应该被调用');
  };
  const service = createAiService({ store, dataDir, fetchImpl, logger: silentLogger() });
  const result = await service.parse('明天放假');
  assert.equal(result.source, 'local');
  assert.equal(result.ok, true);
  assert.equal(called, false);
});

test('service：parse 校验指令长度', async () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const service = createAiService({ store, dataDir, logger: silentLogger() });
  const empty = await service.parse('');
  assert.equal(empty.ok, false);
  assert.match(empty.message, /1–500/);
  const tooLong = await service.parse('顺延'.repeat(300));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.message, /1–500/);
});

test('service：apply/undo 往返正确', () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const service = createAiService({ store, dataDir, logger: silentLogger() });

  const beforeTime = store.state.schedules.find((item) => item.id === 'sched-1').time;
  const applied = service.apply([{ op: 'shift', minutes: 5 }]);
  assert.equal(applied.ok, true);
  assert.ok(applied.changed > 0);
  assert.ok(applied.summary.length > 0);
  assert.equal(store.state.schedules.find((item) => item.id === 'sched-1').time, '08:05');

  const undone = service.undo();
  assert.equal(undone.ok, true);
  assert.equal(store.state.schedules.find((item) => item.id === 'sched-1').time, beforeTime);

  const again = service.undo();
  assert.equal(again.ok, false);
  assert.equal(again.message, '没有可撤销的操作');
});

test('service：apply 非法操作时 ok:false 且不改状态', () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const service = createAiService({ store, dataDir, logger: silentLogger() });
  const snapshot = JSON.stringify(store.state);
  const result = service.apply([{ op: 'setTime', id: 'sched-nope', time: '09:00' }]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length >= 1);
  assert.equal(JSON.stringify(store.state), snapshot);
});

test('service：apiKey 保存到 dataDir/ai.json，status 不返回 key', () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const service = createAiService({ store, dataDir, logger: silentLogger() });

  const status = service.updateSettings({
    apiKey: 'sk-abc123',
    baseUrl: 'https://api.deepseek.com/',
    model: 'deepseek-reasoner',
    enabled: true,
  });
  assert.equal(status.hasKey, true);
  assert.equal(status.configured, true);
  assert.equal(status.enabled, true);
  assert.equal(status.baseUrl, 'https://api.deepseek.com');
  assert.equal(status.model, 'deepseek-reasoner');
  assert.ok(status.filePath.endsWith('ai.json'));
  assert.equal(JSON.stringify(status).includes('sk-abc123'), false, 'status 不得返回 key');

  const filePath = path.join(dataDir, 'ai.json');
  assert.equal(fs.existsSync(filePath), true);
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(saved.apiKey, 'sk-abc123');
  assert.equal(saved.baseUrl, 'https://api.deepseek.com');
  assert.equal(saved.model, 'deepseek-reasoner');
  assert.ok(saved.savedAt);

  // 空字符串 = 清除 Key
  const cleared = service.updateSettings({ apiKey: '' });
  assert.equal(cleared.hasKey, false);
  assert.equal(cleared.configured, false);
  const clearedFile = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(clearedFile.apiKey, '');
});

test('service：updateSettings 拒绝非法 baseUrl/model', () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const service = createAiService({ store, dataDir, logger: silentLogger() });
  assert.throws(() => service.updateSettings({ baseUrl: 'ftp://example.com' }), /baseUrl/);
  assert.throws(() => service.updateSettings({ model: '' }), /model/);
  assert.throws(() => service.updateSettings({ enabled: 'yes' }), /enabled/);
});

test('service：test() 无 Key / 有 Key 两条路径', async () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const service = createAiService({ store, dataDir, logger: silentLogger() });

  const noKey = await service.test();
  assert.equal(noKey.ok, false);
  assert.match(noKey.message, /未配置 API Key/);

  const capture = {};
  const fetchImpl = fakeJsonFetch({ choices: [{ message: { content: 'pong' } }] }, capture);
  const serviceWithKey = createAiService({ store, dataDir, fetchImpl, logger: silentLogger() });
  serviceWithKey.updateSettings({ apiKey: 'sk-test', enabled: true });
  const ok = await serviceWithKey.test();
  assert.equal(ok.ok, true);
  assert.equal(capture.body.messages.length, 1);
  assert.equal(capture.body.messages[0].content, 'ping');
  assert.equal(capture.body.max_tokens, 1);
});

test('service：test() 支持临时覆盖 baseUrl/model/apiKey，且不落盘', async () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const capture = {};
  const fetchImpl = fakeJsonFetch({ choices: [{ message: { content: 'pong' } }] }, capture);
  const service = createAiService({ store, dataDir, fetchImpl, logger: silentLogger() });

  const result = await service.test({
    baseUrl: 'https://example.test/v1',
    model: 'demo-model',
    apiKey: 'sk-temp-only',
  });
  assert.equal(result.ok, true);
  assert.match(result.message, /demo-model/);
  assert.equal(capture.url, 'https://example.test/v1/chat/completions');
  assert.equal(capture.body.model, 'demo-model');
  assert.equal(capture.init.headers.Authorization, 'Bearer sk-temp-only');

  // 临时测试不落盘
  const aiFile = path.join(dataDir, 'ai.json');
  const raw = fs.existsSync(aiFile) ? fs.readFileSync(aiFile, 'utf8') : '';
  assert.equal(raw.includes('sk-temp-only'), false);
  assert.equal(service.status().hasKey, false);
});

test('service：describeAiError 把常见错误翻译成中文提示', () => {
  assert.match(describeAiError('HTTP 401'), /API Key 无效或已过期/);
  assert.match(describeAiError('HTTP 402'), /余额不足/);
  assert.match(describeAiError('HTTP 403'), /拒绝访问/);
  assert.match(describeAiError('HTTP 404'), /Base URL/);
  assert.match(describeAiError('HTTP 429'), /限流/);
  assert.match(describeAiError('请求超时（25 秒）'), /超时/);
  assert.equal(describeAiError(''), '未知错误');
});

test('service：大模型 401 时回退本地规则并给出可读原因', async () => {
  const store = createFakeStore(createState());
  const dataDir = makeDataDir(test);
  const fetchImpl = async () => ({ ok: false, status: 401, async json() { return {}; } });
  const service = createAiService({ store, dataDir, fetchImpl, logger: silentLogger() });
  service.updateSettings({ apiKey: 'sk-bad', enabled: true });

  const result = await service.parse('所有铃声顺延 5 分钟');
  assert.equal(result.source, 'local');
  assert.ok(result.warnings.some((line) => /API Key 无效或已过期/.test(line)));
});

test('service：buildStateSummary 含日程与正式铃信息', () => {
  const state = createState();
  const summary = buildStateSummary(state, new Date(2026, 11, 11, 9, 0, 0));
  assert.match(summary, /当前日期：2026-12-11/);
  assert.match(summary, /第一节上课/);
  assert.match(summary, /正式铃/);
  assert.match(summary, /上课铃/);
});

test('service：SYSTEM_PROMPT 约定只输出 JSON', () => {
  assert.match(SYSTEM_PROMPT, /只输出一个 JSON/);
  assert.match(SYSTEM_PROMPT, /operations/);
});
