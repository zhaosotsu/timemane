/**
 * 后端集成测试：真实启动 HTTP 服务（临时端口 + 临时 DATA_DIR），覆盖契约 §7 主要端点。
 * 运行：node --test test/api.test.js
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createServer } from '../src/server.js';

let instance = null;
let dataDir = '';
let baseUrl = '';
let authToken = '';

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function todayKey() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** 生成一个最小合法 WAV（16bit/8kHz 单声道，默认 0.2 秒） */
function makeWav({ seconds = 0.2, sampleRate = 8000 } = {}) {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // 单声道
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

/**
 * 发起 API 请求
 * @returns {Promise<{status:number, data:any, text:string, headers:Headers}>}
 */
async function call(method, urlPath, { body, headers = {}, auth = true, rawBody, contentType } = {}) {
  const requestHeaders = { ...headers };
  if (auth && authToken) requestHeaders['X-Token'] = authToken;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (contentType) requestHeaders['Content-Type'] = contentType;
  } else if (body !== undefined) {
    requestHeaders['Content-Type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: requestHeaders,
    body: payload,
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: response.status, data, text, headers: response.headers };
}

function findSpeaker(state, id) {
  return (state.speakers || []).find((speaker) => speaker.id === id);
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timemane-api-'));
  instance = await createServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    autoDiscover: false,
    tickMs: 60000,
  });
  baseUrl = `http://127.0.0.1:${instance.port}`;
});

after(async () => {
  if (instance) {
    await instance.close();
    instance = null;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      /* Windows 上偶发占用时忽略 */
    }
  }
});

/* ------------------------------------------------------------------ */
/* 基础：health / auth / state                                         */
/* ------------------------------------------------------------------ */

test('health / auth / state 基础快照', async () => {
  const health = await call('GET', '/api/health', { auth: false });
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.name, 'timemane');
  assert.equal(typeof health.data.version, 'string');
  assert.equal(typeof health.data.uptimeMs, 'number');
  assert.ok(!Number.isNaN(Date.parse(health.data.time)));

  const authInfo = await call('GET', '/api/auth', { auth: false });
  assert.equal(authInfo.status, 200);
  assert.equal(authInfo.data.pinEnabled, false);

  const snapshot = await call('GET', '/api/state');
  assert.equal(snapshot.status, 200);
  assert.ok(snapshot.data.state);
  assert.ok(snapshot.data.runtime);
  assert.equal(snapshot.data.state.settings.pinHash, undefined);
  assert.equal(snapshot.data.state.settings.pinEnabled, false);
  assert.equal(snapshot.data.runtime.auth.pinEnabled, false);
  assert.ok(Array.isArray(snapshot.data.state.bells));
  assert.equal(snapshot.data.state.bells.length, 10);
  assert.equal(snapshot.data.runtime.today.date, todayKey());
  assert.ok(Array.isArray(snapshot.data.runtime.next));
  assert.equal(snapshot.data.runtime.server.port, instance.port);
  assert.deepEqual(snapshot.data.runtime.server.extraPorts, []);
  assert.equal(snapshot.data.runtime.server.mdnsHost, '');
  assert.equal(typeof snapshot.data.runtime.nowMs, 'number');
  assert.equal(snapshot.data.runtime.scheduler.tickMs, 60000);

  const missing = await call('GET', '/api/does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'NOT_FOUND');
});

test('calendar 设置今日假日（同时避免调度器在测试中误触发）', async () => {
  const response = await call('PUT', '/api/calendar', {
    body: {
      termStart: '2026-09-01',
      termEnd: '2027-01-20',
      overrides: [{ date: todayKey(), kind: 'holiday', name: '测试停铃', skip: [], extra: [] }],
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.data.state.calendar.overrides.length, 1);
  assert.equal(response.data.state.calendar.termStart, '2026-09-01');
  assert.equal(response.data.runtime.today.dayType, 'holiday');
  assert.ok(response.data.runtime.today.notes.some((note) => note.includes('测试停铃')));
});

test('PATCH settings 部分更新且拒绝 pinHash', async () => {
  const response = await call('PATCH', '/api/settings', {
    body: {
      dryRun: true,
      schoolName: '测试学校',
      defaultVolume: 75,
      pinHash: 'a'.repeat(64),
      unknownField: 1,
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.data.state.settings.dryRun, true);
  assert.equal(response.data.state.settings.schoolName, '测试学校');
  assert.equal(response.data.state.settings.defaultVolume, 75);
  assert.equal(response.data.state.settings.pinHash, undefined);
  assert.equal(response.data.state.settings.pinEnabled, false);
  assert.equal(response.data.state.settings.unknownField, undefined);

  const invalid = await call('PATCH', '/api/settings', { body: { defaultVolume: 200 } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'INVALID_VOLUME');
});

test('小爱云端语音播报：状态 / 未配置校验 / 设置归一化', async () => {
  const status = await call('GET', '/api/xiaomi/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.configured, false);
  assert.deepEqual(status.data.devices, []);
  assert.equal(status.data.settings.enabled, false);

  const enable = await call('PATCH', '/api/settings', { body: { xiaomiTts: { enabled: true } } });
  assert.equal(enable.status, 400);
  assert.equal(enable.data.error.code, 'XIAOMI_NOT_CONFIGURED');

  const saved = await call('PATCH', '/api/settings', {
    body: { xiaomiTts: { enabled: false, dids: ['a', 'a', 3], prefix: ' 叮咚，', suffix: '到了' } },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.state.settings.xiaomiTts, {
    enabled: false,
    dids: ['a'],
    prefix: '叮咚，',
    suffix: '到了',
    channel: 'mina',
  });

  const testAnnounce = await call('POST', '/api/xiaomi/test', { body: { text: '测试' } });
  assert.equal(testAnnounce.status, 400);
  assert.equal(testAnnounce.data.error.code, 'XIAOMI_NOT_CONFIGURED');
});

/* ------------------------------------------------------------------ */
/* 作息表 CRUD / bulk / 模板                                           */
/* ------------------------------------------------------------------ */

test('作息表 CRUD', async () => {
  const created = await call('POST', '/api/schedules', {
    body: {
      name: '测试日程',
      time: '12:00',
      days: [1, 2, 3],
      bellId: 'builtin-class',
      type: 'class',
      volume: 80,
      remark: '单测',
      formal: { enabled: false },
    },
  });
  assert.equal(created.status, 201);
  assert.ok(created.data.schedule);
  const id = created.data.schedule.id;
  assert.match(id, /^sched-/);
  assert.equal(created.data.state.schedules.length, 1);
  assert.equal(created.data.state.schedules[0].time, '12:00');
  assert.deepEqual(created.data.state.schedules[0].formal, { enabled: false });

  const invalidTime = await call('POST', '/api/schedules', {
    body: { name: '坏时间', time: '25:00', bellId: 'builtin-class' },
  });
  assert.equal(invalidTime.status, 400);
  assert.equal(invalidTime.data.error.code, 'INVALID_TIME');

  const invalidBell = await call('POST', '/api/schedules', {
    body: { name: '坏铃声', time: '09:00', bellId: 'bell-not-exist' },
  });
  assert.equal(invalidBell.status, 400);
  assert.equal(invalidBell.data.error.code, 'BELL_NOT_FOUND');

  const updated = await call('PATCH', `/api/schedules/${id}`, {
    body: { name: '改名日程', time: '12:05', days: [5], volume: null, formal: { offsetMinutes: 5, bellId: 'builtin-formal', volume: 30 } },
  });
  assert.equal(updated.status, 200);
  const schedule = updated.data.state.schedules.find((item) => item.id === id);
  assert.equal(schedule.name, '改名日程');
  assert.equal(schedule.time, '12:05');
  assert.deepEqual(schedule.days, [5]);
  assert.equal(schedule.volume, null);
  assert.deepEqual(schedule.formal, { offsetMinutes: 5, bellId: 'builtin-formal', volume: 30 });

  const clearedFormal = await call('PATCH', `/api/schedules/${id}`, { body: { formal: null } });
  assert.equal(clearedFormal.status, 200);
  const cleared = clearedFormal.data.state.schedules.find((item) => item.id === id);
  assert.equal(cleared.formal, undefined);

  const deleted = await call('DELETE', `/api/schedules/${id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.state.schedules.length, 0);

  const deleteAgain = await call('DELETE', `/api/schedules/${id}`);
  assert.equal(deleteAgain.status, 404);
  assert.equal(deleteAgain.data.error.code, 'NOT_FOUND');
});

test('作息表批量平移 / 启停 / 删除', async () => {
  const first = await call('POST', '/api/schedules', {
    body: { name: '平移一', time: '10:00', days: [], bellId: 'builtin-notice' },
  });
  const second = await call('POST', '/api/schedules', {
    body: { name: '越界', time: '23:55', days: [], bellId: 'builtin-notice' },
  });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);

  const shifted = await call('POST', '/api/schedules/bulk', {
    body: { action: 'shift', minutes: 10 },
  });
  assert.equal(shifted.status, 200);
  assert.equal(shifted.data.affected, 1);
  assert.equal(shifted.data.dropped, 1);
  const times = shifted.data.state.schedules.map((item) => item.time).sort();
  assert.deepEqual(times, ['10:10', '23:55']);

  const ids = shifted.data.state.schedules.map((item) => item.id);
  const bells = shifted.data.state.bells || [];
  assert.ok(bells.length >= 2, '需要至少两个内置铃声用于批量换铃声测试');
  const bellBulk = await call('POST', '/api/schedules/bulk', {
    body: { action: 'bell', ids, bellId: bells[1].id },
  });
  assert.equal(bellBulk.status, 200);
  assert.equal(bellBulk.data.affected, 2);
  for (const schedule of bellBulk.data.state.schedules) {
    assert.equal(schedule.bellId, bells[1].id);
  }
  const bellInvalid = await call('POST', '/api/schedules/bulk', {
    body: { action: 'bell', ids, bellId: 'builtin-not-exist' },
  });
  assert.equal(bellInvalid.status, 400);
  assert.equal(bellInvalid.data.error.code, 'BELL_NOT_FOUND');

  const volumeBulk = await call('POST', '/api/schedules/bulk', {
    body: { action: 'volume', ids, volume: 35 },
  });
  assert.equal(volumeBulk.status, 200);
  assert.equal(volumeBulk.data.affected, 2);
  for (const schedule of volumeBulk.data.state.schedules) {
    assert.equal(schedule.volume, 35);
  }
  const volumeReset = await call('POST', '/api/schedules/bulk', {
    body: { action: 'volume', ids: [ids[0]], volume: null },
  });
  assert.equal(volumeReset.status, 200);
  const resetTarget = volumeReset.data.state.schedules.find((item) => item.id === ids[0]);
  assert.equal(resetTarget.volume, null);
  const volumeInvalid = await call('POST', '/api/schedules/bulk', {
    body: { action: 'volume', ids, volume: 120 },
  });
  assert.equal(volumeInvalid.status, 400);
  assert.equal(volumeInvalid.data.error.code, 'INVALID_VOLUME');

  const disabled = await call('POST', '/api/schedules/bulk', {
    body: { action: 'disable', ids: [ids[0]] },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.affected, 1);
  const target = disabled.data.state.schedules.find((item) => item.id === ids[0]);
  assert.equal(target.enabled, false);

  const deleted = await call('POST', '/api/schedules/bulk', { body: { action: 'delete' } });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.affected, 2);
  assert.equal(deleted.data.state.schedules.length, 0);

  const invalid = await call('POST', '/api/schedules/bulk', { body: { action: 'nope' } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'INVALID_ACTION');
});

test('从模板生成作息表', async () => {
  const created = await call('POST', '/api/schedules/template', {
    body: { template: 'primary', replace: true },
  });
  assert.equal(created.status, 200);
  assert.ok(created.data.created > 10);
  assert.equal(created.data.state.schedules.length, created.data.created);
  for (const schedule of created.data.state.schedules) {
    assert.match(schedule.time, /^\d{2}:\d{2}$/);
    assert.ok(schedule.bellId.startsWith('builtin-'));
  }

  const appended = await call('POST', '/api/schedules/template', {
    body: { template: 'high', replace: false },
  });
  assert.equal(appended.status, 200);
  assert.equal(
    appended.data.state.schedules.length,
    created.data.created + appended.data.created,
  );

  const invalid = await call('POST', '/api/schedules/template', { body: { template: 'nope' } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'INVALID_TEMPLATE');
});

/* ------------------------------------------------------------------ */
/* 音箱                                                                */
/* ------------------------------------------------------------------ */

test('音箱添加 / 重复 / 修改 / 探测 / 音量 / 测试', async () => {
  const local = await call('POST', '/api/speakers', {
    body: { name: '本机声卡', protocol: 'local', host: '127.0.0.1', location: '广播室' },
  });
  assert.equal(local.status, 201);
  assert.match(local.data.speaker.id, /^spk-/);
  assert.equal(local.data.speaker.protocol, 'local');

  const dlna = await call('POST', '/api/speakers', {
    body: { name: '测试小爱', host: '192.168.99.99', port: 9999, udn: 'uuid:test-speaker', model: 'LX06' },
  });
  assert.equal(dlna.status, 201);
  const dlnaId = dlna.data.speaker.id;
  assert.equal(dlna.data.speaker.descriptionUrl, 'http://192.168.99.99:9999/description.xml');
  assert.equal(dlna.data.state.speakers.length, 2);

  const duplicate = await call('POST', '/api/speakers', {
    body: { name: '重复小爱', host: '192.168.99.99', port: 9999, udn: 'uuid:test-speaker' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code, 'SPEAKER_EXISTS');

  const patched = await call('PATCH', `/api/speakers/${dlnaId}`, {
    body: { name: '改名小爱', location: '教学楼A', volume: 40 },
  });
  assert.equal(patched.status, 200);
  const patchedSpeaker = findSpeaker(patched.data.state, dlnaId);
  assert.equal(patchedSpeaker.name, '改名小爱');
  assert.equal(patchedSpeaker.location, '教学楼A');
  assert.equal(patchedSpeaker.volume, 40);

  // 模拟模式下 check 不联网
  const checked = await call('POST', `/api/speakers/${dlnaId}/check`, { body: {} });
  assert.equal(checked.status, 200);
  assert.equal(checked.data.status.online, true);
  assert.ok(checked.data.runtime.speakers[dlnaId]);

  const volume = await call('POST', `/api/speakers/${dlnaId}/volume`, { body: { volume: 33 } });
  assert.equal(volume.status, 200);
  assert.equal(volume.data.ok, true);
  assert.equal(volume.data.volume, 33);
  assert.equal(findSpeaker(volume.data.state, dlnaId).volume, 33);

  const tested = await call('POST', `/api/speakers/${dlnaId}/test`, { body: {} });
  assert.equal(tested.status, 200);
  assert.ok(Array.isArray(tested.data.results));
  assert.equal(tested.data.results.length, 1);
  assert.equal(tested.data.results[0].ok, true);
});

test('手动播放 / 停止 / 全局音量（模拟模式）', async () => {
  const play = await call('POST', '/api/play', {
    body: { bellId: 'builtin-class', targets: ['all'], volume: 66, name: '单测播放' },
  });
  assert.equal(play.status, 200);
  assert.ok(Array.isArray(play.data.results));
  assert.equal(play.data.results.length, 2);
  assert.ok(play.data.results.every((result) => result.ok));
  assert.equal(play.data.runtime.playing.bellId, 'builtin-class');
  assert.ok(play.data.runtime.playing.endsAtMs > Date.now() - 5000);
  assert.ok(Array.isArray(play.data.runtime.playing.targets));

  const stop = await call('POST', '/api/stop', { body: {} });
  assert.equal(stop.status, 200);
  assert.equal(stop.data.runtime.playing, null);
  assert.ok(stop.data.results.length >= 1);

  const playMissing = await call('POST', '/api/play', { body: { bellId: 'bell-not-exist' } });
  assert.equal(playMissing.status, 404);
  assert.equal(playMissing.data.error.code, 'BELL_NOT_FOUND');

  const volume = await call('POST', '/api/volume', { body: { volume: 42 } });
  assert.equal(volume.status, 200);
  assert.equal(volume.data.volume, 42);
  assert.equal(volume.data.state.settings.defaultVolume, 42);
  assert.ok(volume.data.state.speakers.every((speaker) => speaker.volume === 42 || speaker.protocol === 'local'));
});

test('删除音箱同时从日程目标中移除', async () => {
  const snapshot = await call('GET', '/api/state');
  const speaker = (snapshot.data.state.speakers || []).find((item) => item.protocol === 'dlna');
  assert.ok(speaker);

  // 建一条只指向该音箱的日程，删除音箱后目标应回退为 all
  const schedule = await call('POST', '/api/schedules', {
    body: { name: '定向日程', time: '11:00', days: [], bellId: 'builtin-notice', targets: [speaker.id] },
  });
  assert.equal(schedule.status, 201);
  const scheduleId = schedule.data.schedule.id;

  const deleted = await call('DELETE', `/api/speakers/${speaker.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(findSpeaker(deleted.data.state, speaker.id), undefined);
  const target = deleted.data.state.schedules.find((item) => item.id === scheduleId);
  assert.deepEqual(target.targets, ['all']);
});

/* ------------------------------------------------------------------ */
/* 铃声：列表 / 上传 / Range / 重命名 / 删除                            */
/* ------------------------------------------------------------------ */

test('铃声上传 + Range 播放 + 重命名 + 删除', async () => {
  const listed = await call('GET', '/api/state');
  const builtinCount = listed.data.state.bells.length;

  const wav = makeWav({ seconds: 0.2 });
  const uploaded = await call(
    'POST',
    `/api/bells/upload?name=${encodeURIComponent('单元测试.wav')}`,
    { rawBody: wav, contentType: 'audio/wav' },
  );
  assert.equal(uploaded.status, 201);
  assert.ok(uploaded.data.bell);
  assert.match(uploaded.data.bell.id, /^bell-/);
  assert.equal(uploaded.data.bell.kind, 'upload');
  assert.equal(uploaded.data.bell.mime, 'audio/wav');
  assert.equal(uploaded.data.state.bells.length, builtinCount + 1);
  assert.ok(uploaded.data.bell.durationMs >= 150 && uploaded.data.bell.durationMs <= 300);
  assert.ok(fs.existsSync(path.join(dataDir, 'bells', 'uploads', uploaded.data.bell.file)));

  // Range 请求：206 + Content-Range
  const rangeResponse = await fetch(
    `${baseUrl}/audio/upload/${encodeURIComponent(uploaded.data.bell.file)}`,
    { headers: { Range: 'bytes=0-99' } },
  );
  assert.equal(rangeResponse.status, 206);
  assert.equal(rangeResponse.headers.get('accept-ranges'), 'bytes');
  assert.equal(rangeResponse.headers.get('content-range'), `bytes 0-99/${uploaded.data.bell.sizeBytes}`);
  const chunk = Buffer.from(await rangeResponse.arrayBuffer());
  assert.equal(chunk.length, 100);

  // HEAD 请求
  const headResponse = await fetch(
    `${baseUrl}/audio/upload/${encodeURIComponent(uploaded.data.bell.file)}`,
    { method: 'HEAD' },
  );
  assert.equal(headResponse.status, 200);
  assert.equal(Number(headResponse.headers.get('content-length')), uploaded.data.bell.sizeBytes);

  // 内置音频也支持 Range
  const builtinRange = await fetch(`${baseUrl}/audio/builtin/builtin-class.mp3`, {
    headers: { Range: 'bytes=0-49' },
  });
  assert.equal(builtinRange.status, 206);
  assert.equal(builtinRange.headers.get('content-type'), 'audio/mpeg');
  await builtinRange.arrayBuffer();

  // 目录穿越防护
  const traversal = await fetch(`${baseUrl}/audio/builtin/..%2F..%2Fpackage.json`);
  assert.ok(traversal.status === 403 || traversal.status === 404);

  // 重命名
  const renamed = await call('PATCH', `/api/bells/${uploaded.data.bell.id}`, { body: { name: '改过的铃声' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.state.bells.find((bell) => bell.id === uploaded.data.bell.id).name, '改过的铃声');

  // 内置铃声不可删除
  const deleteBuiltin = await call('DELETE', '/api/bells/builtin-class');
  assert.equal(deleteBuiltin.status, 400);
  assert.equal(deleteBuiltin.data.error.code, 'BUILTIN_READ_ONLY');

  // 删除上传铃声
  const deleted = await call('DELETE', `/api/bells/${uploaded.data.bell.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.state.bells.length, builtinCount);
  assert.ok(!fs.existsSync(path.join(dataDir, 'bells', 'uploads', uploaded.data.bell.file)));

  // 不支持的格式
  const badFormat = await call('POST', `/api/bells/upload?name=${encodeURIComponent('x.txt')}`, {
    rawBody: Buffer.from('hello'),
    contentType: 'text/plain',
  });
  assert.equal(badFormat.status, 415);
});

/* ------------------------------------------------------------------ */
/* 日历 / 日志 / 备份                                                  */
/* ------------------------------------------------------------------ */

test('日历整体替换与校验', async () => {
  const snapshot = await call('GET', '/api/state');
  const scheduleId = snapshot.data.state.schedules[0].id;

  const response = await call('PUT', '/api/calendar', {
    body: {
      termStart: '2027-02-01',
      termEnd: '2027-07-01',
      overrides: [
        { date: todayKey(), kind: 'holiday', name: '测试停铃', skip: [], extra: [] },
        {
          date: '2027-01-15',
          kind: 'custom',
          name: '期末考试',
          skip: [scheduleId],
          extra: [{ time: '10:00', bellId: 'builtin-notice', name: '临时铃', volume: 70, targets: ['all'] }],
        },
      ],
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.data.state.calendar.overrides.length, 2);
  const custom = response.data.state.calendar.overrides.find((override) => override.date === '2027-01-15');
  assert.deepEqual(custom.skip, [scheduleId]);
  assert.equal(custom.extra[0].name, '临时铃');
  assert.equal(response.data.runtime.today.dayType, 'holiday');

  const invalid = await call('PUT', '/api/calendar', { body: { termStart: '2027-02-30' } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'INVALID_DATE');
});

test('日志查询 / 清空', async () => {
  const logs = await call('GET', '/api/logs?limit=5');
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray(logs.data.logs));
  assert.ok(logs.data.logs.length <= 5);
  if (logs.data.logs.length > 0) {
    const first = logs.data.logs[0];
    assert.ok(first.id);
    assert.ok(first.at);
    assert.ok(first.type);
  }

  const cleared = await call('DELETE', '/api/logs');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.state.logs.length, 0);
});

test('调度 tick：到点触发 / 不重复 / 静音跳过', async () => {
  // 清空日程与停铃日（默认每天响铃，这里不需要再设工作日/调休）
  await call('POST', '/api/schedules/bulk', { body: { action: 'delete' } });
  await call('PUT', '/api/calendar', { body: { termStart: '', termEnd: '', overrides: [] } });
  await call('PATCH', '/api/settings', { body: { dryRun: true, muteAll: false } });

  const schedule = await call('POST', '/api/schedules', {
    body: { name: '调度测试', time: '07:30', days: [], bellId: 'builtin-notice', targets: ['all'] },
  });
  assert.equal(schedule.status, 201);
  const scheduleId = schedule.data.schedule.id;

  const fakeTime = new Date();
  fakeTime.setHours(7, 30, 0, 0);

  const firstTick = await instance.api.tick(fakeTime);
  assert.deepEqual(firstTick, [`schedule:${scheduleId}`]);

  const afterTick = await call('GET', '/api/state');
  const firedToday = instance.store.state.runtime.fired[todayKey()] || [];
  assert.ok(firedToday.includes(`schedule:${scheduleId}`));
  assert.ok(afterTick.data.runtime.playing);
  assert.equal(afterTick.data.runtime.playing.source, 'schedule');
  const playLog = afterTick.data.state.logs.find((log) => log.title.includes('调度测试'));
  assert.ok(playLog);
  assert.equal(playLog.source, 'schedule');
  assert.equal(playLog.result, 'ok');

  // 同一天同一分钟不会重复触发
  const secondTick = await instance.api.tick(fakeTime);
  assert.equal(secondTick, null);

  // 静音：标记已触发但记 skip 日志、不发声
  await call('POST', '/api/stop', { body: {} });
  await call('PATCH', '/api/settings', { body: { muteAll: true } });
  const mutedSchedule = await call('POST', '/api/schedules', {
    body: { name: '静音测试', time: '07:31', days: [], bellId: 'builtin-notice', targets: ['all'] },
  });
  const mutedFake = new Date();
  mutedFake.setHours(7, 31, 0, 0);
  const mutedTick = await instance.api.tick(mutedFake);
  const mutedId = mutedSchedule.data.schedule.id;
  assert.deepEqual(mutedTick, []); // 静音条目不进入播放队列
  assert.ok((instance.store.state.runtime.fired[todayKey()] || []).includes(`schedule:${mutedId}`));
  const afterMuted = await call('GET', '/api/state');
  const skipLog = afterMuted.data.state.logs.find((log) => log.title.includes('静音测试'));
  assert.equal(skipLog.result, 'skip');
  assert.equal(afterMuted.data.runtime.playing, null);

  await call('PATCH', '/api/settings', { body: { muteAll: false } });
});

test('备份导出 / 导入', async () => {
  const exported = await call('GET', '/api/backup');
  assert.equal(exported.status, 200);
  assert.ok(exported.data.exportedAt);
  assert.ok(exported.data.version);
  assert.ok(exported.data.state);
  assert.equal(exported.data.state.settings.pinHash, undefined);
  assert.ok(Array.isArray(exported.data.state.schedules));

  const backupState = JSON.parse(JSON.stringify(exported.data.state));
  backupState.settings.schoolName = '备份恢复学校';
  backupState.schedules = backupState.schedules.slice(0, 2);

  const imported = await call('POST', '/api/backup', { body: { state: backupState } });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.state.settings.schoolName, '备份恢复学校');
  assert.equal(imported.data.state.schedules.length, 2);
  assert.ok(imported.data.runtime);

  const invalid = await call('POST', '/api/backup', { body: { state: {} } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'INVALID_BACKUP');
});

/* ------------------------------------------------------------------ */
/* SSE                                                                 */
/* ------------------------------------------------------------------ */

test('SSE 收到 hello 与 mutation state', async () => {
  const controller = new AbortController();
  const events = [];
  let reader = null;
  const timeoutTimer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${baseUrl}/api/events?clientId=c-test`, {
      signal: controller.signal,
      headers: { Accept: 'text/event-stream' },
    });
    assert.equal(response.status, 200);
    assert.match(String(response.headers.get('content-type') || ''), /text\/event-stream/);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    async function pumpUntil(predicate) {
      for (let guard = 0; guard < 200 && !predicate(); guard += 1) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const matched = /^event: ([^\n]+)\ndata: (.*)$/s.exec(frame);
          if (matched) {
            try {
              events.push({ event: matched[1].trim(), data: JSON.parse(matched[2]) });
            } catch {
              /* 非 JSON 事件忽略 */
            }
          }
          index = buffer.indexOf('\n\n');
        }
      }
    }

    await pumpUntil(() => events.some((item) => item.event === 'hello'));
    const hello = events.find((item) => item.event === 'hello');
    assert.equal(hello.data.clientId, 'c-test');
    assert.ok(hello.data.serverNow);

    // 触发一次 mutation，等待 SSE state
    const patched = await call('PATCH', '/api/settings', { body: { defaultVolume: 58 } });
    assert.equal(patched.status, 200);
    await pumpUntil(() => events.some((item) => item.event === 'state'));
    const stateEvent = events.find((item) => item.event === 'state');
    assert.equal(stateEvent.data.reason, 'mutation');
    assert.equal(stateEvent.data.state.settings.defaultVolume, 58);
    assert.ok(stateEvent.data.runtime.nowMs);
  } finally {
    clearTimeout(timeoutTimer);
    controller.abort();
    try {
      await reader?.cancel();
    } catch {
      /* 忽略 */
    }
  }
});

/* ------------------------------------------------------------------ */
/* PIN 鉴权                                                            */
/* ------------------------------------------------------------------ */

test('PIN 设置 / 未授权 / 登录 / 限速 / 取消', async () => {
  const pinSet = await call('POST', '/api/settings/pin', { body: { pin: '1234' } });
  assert.equal(pinSet.status, 200);
  assert.equal(pinSet.data.state.settings.pinEnabled, true);

  const unauthorized = await call('GET', '/api/state', { auth: false });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.data.error.code, 'UNAUTHORIZED');

  // 未授权时写操作也拒绝
  const unauthorizedWrite = await call('PATCH', '/api/settings', { body: { muteAll: true }, auth: false });
  assert.equal(unauthorizedWrite.status, 401);

  const wrongPin = await call('POST', '/api/login', { body: { pin: '9999' }, auth: false });
  assert.equal(wrongPin.status, 401);
  assert.equal(wrongPin.data.error.code, 'BAD_PIN');

  const login = await call('POST', '/api/login', { body: { pin: '1234' }, auth: false });
  assert.equal(login.status, 200);
  assert.ok(login.data.token);
  assert.equal(login.data.pinEnabled, true);
  authToken = login.data.token;

  const authorized = await call('GET', '/api/state');
  assert.equal(authorized.status, 200);

  // token 错误 → 401
  const badToken = await call('GET', '/api/state', { auth: false, headers: { 'X-Token': 'f'.repeat(64) } });
  assert.equal(badToken.status, 401);

  // 连续错误 PIN 触发 5 次/分钟限速
  for (let i = 0; i < 5; i += 1) {
    const failed = await call('POST', '/api/login', { body: { pin: '0000' }, auth: false });
    assert.equal(failed.status, 401);
  }
  const rateLimited = await call('POST', '/api/login', { body: { pin: '1234' }, auth: false });
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.data.error.code, 'RATE_LIMITED');

  // 用已获得的 token 取消 PIN
  const pinCleared = await call('POST', '/api/settings/pin', { body: { pin: '' } });
  assert.equal(pinCleared.status, 200);
  assert.equal(pinCleared.data.state.settings.pinEnabled, false);
  authToken = '';

  const openAgain = await call('GET', '/api/state', { auth: false });
  assert.equal(openAgain.status, 200);
});

test('额外端口别名（如 80）：同一套接口可访问', async () => {
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timemane-extra-'));
  const extraPort = 20000 + Math.floor(Math.random() * 10000);
  const extraInstance = await createServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: extraDir,
    autoDiscover: false,
    extraPorts: [extraPort],
  });
  try {
    assert.deepEqual(extraInstance.extraPorts, [extraPort]);
    assert.deepEqual(extraInstance.serverInfo.extraPorts, [extraPort]);
    const response = await fetch(`http://127.0.0.1:${extraPort}/api/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.name, 'timemane');
  } finally {
    await extraInstance.close();
    fs.rmSync(extraDir, { recursive: true, force: true });
  }
});
/* ------------------------------------------------------------------ */
/* v1.9.0：正式铃 / 节次生成 / 体检 / AI 调整                          */
/* ------------------------------------------------------------------ */

test('正式铃设置：可开关、改偏移与铃声；非法铃声返回 400', async () => {
  const snapshot = await call('GET', '/api/state');
  const original = snapshot.data.state.settings.formalBell;
  assert.ok(original);
  assert.equal(typeof original.enabled, 'boolean');

  const patched = await call('PATCH', '/api/settings', {
    body: { formalBell: { enabled: false, offsetMinutes: 3, volume: 40 } },
  });
  assert.equal(patched.status, 200);
  const fb = patched.data.state.settings.formalBell;
  assert.equal(fb.enabled, false);
  assert.equal(fb.offsetMinutes, 3);
  assert.equal(fb.volume, 40);
  assert.equal(fb.bellId, original.bellId);

  const bad = await call('PATCH', '/api/settings', { body: { formalBell: { bellId: 'not-exist' } } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'INVALID_BELL');

  const restored = await call('PATCH', '/api/settings', { body: { formalBell: original } });
  assert.equal(restored.status, 200);
});

test('运行时：今日计划给出正式铃派生统计', async () => {
  const snapshot = await call('GET', '/api/state');
  const formal = snapshot.data.runtime.today.formal;
  assert.ok(formal);
  assert.equal(typeof formal.enabled, 'boolean');
  assert.equal(typeof formal.offsetMinutes, 'number');
  assert.ok(Array.isArray(formal.skipped));
});

test('节次生成：preview 不落库，apply 写入并记录参数，audit 可体检', async () => {
  const config = {
    wakeTime: '06:30',
    readingStart: '07:00',
    readingMinutes: 40,
    morningStart: '07:50',
    morningPeriods: 2,
    periodMinutes: 40,
    breakMinutes: 10,
    activityEnabled: false,
    includeLunch: false,
    noonStart: '12:40',
    noonEnd: '13:40',
    afternoonStart: '13:50',
    afternoonPeriods: 2,
    dismissTime: '17:30',
    eveningEnabled: false,
    lightsOut: '22:00',
    days: [1, 2, 3, 4, 5],
  };
  const before = await call('GET', '/api/state');
  const beforeCount = before.data.state.schedules.length;

  const preview = await call('POST', '/api/timetable/preview', { body: { config } });
  assert.equal(preview.status, 200);
  assert.ok(preview.data.rows.length >= 8);
  assert.equal(preview.data.existing, beforeCount);
  for (const row of preview.data.rows) {
    assert.ok(/^\d{2}:\d{2}$/.test(row.time));
    assert.equal(typeof row.name, 'string');
    assert.equal(typeof row.type, 'string');
  }
  const afterPreview = await call('GET', '/api/state');
  assert.equal(afterPreview.data.state.schedules.length, beforeCount);

  const applied = await call('POST', '/api/timetable/apply', { body: { config, mode: 'append' } });
  assert.equal(applied.status, 200);
  assert.equal(applied.data.created, preview.data.rows.length);
  assert.equal(applied.data.removed, 0);
  assert.equal(applied.data.state.schedules.length, beforeCount + preview.data.rows.length);
  assert.ok(applied.data.state.settings.timetable.appliedAt);

  const audit = await call('GET', '/api/audit');
  assert.equal(audit.status, 200);
  assert.equal(typeof audit.data.level, 'string');
  assert.ok(audit.data.counts && typeof audit.data.counts.error === 'number');
  assert.ok(Array.isArray(audit.data.issues));

  // 清理：删掉本次追加的日程
  const addedIds = applied.data.state.schedules
    .filter((s) => s.remark === '节次生成')
    .map((s) => s.id);
  for (const id of addedIds) {
    await call('DELETE', `/api/schedules/${encodeURIComponent(id)}`);
  }
  const cleaned = await call('GET', '/api/state');
  assert.equal(cleaned.data.state.schedules.length, beforeCount);
});

test('AI 状态与设置：未配置 Key 时也可用本地规则；非法 baseUrl 报错', async () => {
  const status = await call('GET', '/api/ai/status');
  assert.equal(status.status, 200);
  assert.equal(typeof status.data.enabled, 'boolean');
  assert.equal(typeof status.data.hasKey, 'boolean');
  assert.equal(typeof status.data.baseUrl, 'string');
  assert.equal(status.data.apiKey, undefined);

  const bad = await call('PATCH', '/api/ai/settings', { body: { baseUrl: 'ftp://example.com' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'INVALID_AI_SETTINGS');
});

test('AI 调整：本地规则解析 → 预览 → 应用 → 撤销', async () => {
  const before = await call('GET', '/api/state');
  const original = before.data.state.schedules.map((s) => ({ id: s.id, time: s.time }));
  assert.ok(original.length > 0);

  const parsed = await call('POST', '/api/ai/parse', { body: { instruction: '所有铃声顺延 5 分钟' } });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.data.source, 'local');
  assert.equal(parsed.data.ok, true);
  assert.ok(Array.isArray(parsed.data.operations) && parsed.data.operations.length > 0);

  const applied = await call('POST', '/api/ai/apply', { body: { operations: parsed.data.operations } });
  assert.equal(applied.status, 200);
  assert.equal(applied.data.ok, true);
  assert.ok(applied.data.changed > 0);
  assert.ok(applied.data.state);

  const undone = await call('POST', '/api/ai/undo', { body: {} });
  assert.equal(undone.status, 200);
  assert.equal(undone.data.ok, true);
  const restored = new Map(undone.data.state.schedules.map((s) => [s.id, s.time]));
  for (const item of original) {
    assert.equal(restored.get(item.id), item.time);
  }

  const badInstruction = await call('POST', '/api/ai/parse', { body: { instruction: '' } });
  assert.equal(badInstruction.status, 400);
});

/* ------------------------------------------------------------------ */
/* 远程访问（cloudflared 隧道）                                        */
/* ------------------------------------------------------------------ */

test('远程访问：状态 / 配置 / PIN 强制 / 未安装 cloudflared', async () => {
  const status = await call('GET', '/api/tunnel');
  assert.equal(status.status, 200);
  assert.equal(status.data.state, 'idle');
  assert.equal(status.data.running, false);
  assert.equal(status.data.supported, true);
  assert.equal(typeof status.data.binaryInstalled, 'boolean');
  assert.equal(status.data.config.mode, 'named');
  assert.equal(status.data.config.hasToken, false);
  assert.equal(status.data.token, undefined);
  assert.ok(Array.isArray(status.data.logTail));

  // 非法模式 / 域名
  const badMode = await call('PATCH', '/api/tunnel/settings', { body: { mode: 'bogus' } });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.data.error.code, 'INVALID_FIELD');
  const badHost = await call('PATCH', '/api/tunnel/settings', { body: { hostname: 'not a domain' } });
  assert.equal(badHost.status, 400);
  assert.equal(badHost.data.error.code, 'INVALID_FIELD');

  // 保存配置：token 不回显
  const saved = await call('PATCH', '/api/tunnel/settings', {
    body: { mode: 'quick', hostname: 'bell.example.com', token: 'demo-token-value' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.ok, true);
  assert.equal(saved.data.config.mode, 'quick');
  assert.equal(saved.data.config.hostname, 'bell.example.com');
  assert.equal(saved.data.config.hasToken, true);
  assert.equal(saved.data.token, undefined);
  assert.equal(JSON.stringify(saved.data).includes('demo-token-value'), false);

  // 未启用 PIN：不能启动远程访问
  const noPin = await call('POST', '/api/tunnel/start');
  assert.equal(noPin.status, 409);
  assert.equal(noPin.data.error.code, 'PIN_REQUIRED');

  // 启用 PIN 后：本机没装 cloudflared 时应提示先安装
  const pinSet = await call('POST', '/api/settings/pin', { body: { pin: '2468' } });
  assert.equal(pinSet.status, 200);
  // 直接用服务端派生的 token（前面 PIN 测试已把本 IP 的失败次数打满，避免再走登录限速）
  authToken = instance.auth.currentToken();
  assert.ok(authToken);

  const unauthorized = await call('GET', '/api/tunnel', { auth: false });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.data.error.code, 'UNAUTHORIZED');

  const fresh = await call('GET', '/api/tunnel');
  if (fresh.data.binaryInstalled) {
    assert.equal(fresh.data.pinRequired, true);
  } else {
    const missing = await call('POST', '/api/tunnel/start');
    assert.equal(missing.status, 409);
    assert.equal(missing.data.error.code, 'CLOUDFLARED_MISSING');
  }

  // 停止一个没启动的隧道：幂等成功
  const stopped = await call('POST', '/api/tunnel/stop');
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.ok, true);
  assert.equal(stopped.data.status.state, 'idle');

  // 恢复：取消 PIN
  const cleared = await call('POST', '/api/settings/pin', { body: { pin: '' } });
  assert.equal(cleared.status, 200);
  authToken = '';
});
