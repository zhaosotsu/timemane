/**
 * 小米云语音播报（可选通道）单元测试
 * - 签名算法与 Python 实现（mijiaAPI.miutils）逐项对照
 * - MIoT 规格解析 / 配置归一化 / 播报文本
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encSignature,
  encryptParams,
  encryptRc4,
  getMiotProperty,
  isXiaoAiSpeaker,
  resolveTtsActions,
  setMiotProperty,
  signedNonce,
} from '../src/xiaomi/cloud.js';
import {
  buildAnnounceText,
  normalizeConfig,
} from '../src/xiaomi/tts.js';
import { createState, normalizeState, normalizeXiaomiTts } from '../src/core/state.js';
import { createScheduler } from '../src/api.js';

const VECTOR = {
  ssecurity: 'c2VjdXJpdHktdGVzdC1rZXk=',
  nonce: 'AQIDBAUGBwga',
  signed: '/9lg0bBhgMuCf7kRRWMOqYivBKlWm/3RNiAcCypaFY0=',
  signature: 'sdgWeNHRF0GpJtkXCnfhrF1C/PA=',
  encrypted: 'bePu314=',
  params: {
    data: 'fqTjkQtqnw==',
    rc4_hash__: 'duLl5FQVqheM40dFRYVpblh7nS1ImkDV09UwIw==',
    signature: 'R3hOhIvt625O9074FxYC10ciWQk=',
    ssecurity: 'c2VjdXJpdHktdGVzdC1rZXk=',
    _nonce: 'AQIDBAUGBwga',
  },
};

test('signedNonce 与 Python 实现一致', () => {
  assert.equal(signedNonce(VECTOR.ssecurity, VECTOR.nonce), VECTOR.signed);
});

test('encSignature 与 Python 实现一致', () => {
  assert.equal(
    encSignature('/test', 'POST', VECTOR.signed, { data: '{"a":1}' }),
    VECTOR.signature,
  );
});

test('encryptRc4 丢弃 1024 字节密钥流后与 Python 一致', () => {
  assert.equal(encryptRc4(VECTOR.signed, 'hello'), VECTOR.encrypted);
});

test('encryptParams 生成完整加密参数', () => {
  const params = encryptParams('/test', 'POST', VECTOR.signed, VECTOR.nonce, { data: '{"a":1}' }, VECTOR.ssecurity);
  assert.deepEqual(params, VECTOR.params);
});

test('isXiaoAiSpeaker 识别小爱音箱', () => {
  assert.equal(isXiaoAiSpeaker({ model: 'xiaomi.wifispeaker.oh2' }), true);
  assert.equal(isXiaoAiSpeaker({ spec_type: 'urn:miot-spec-v2:device:speaker:0000A015:xiaomi-lx04:2' }), true);
  assert.equal(isXiaoAiSpeaker({ model: 'yeelink.light.bslamp2' }), false);
  assert.equal(isXiaoAiSpeaker(null), false);
});

test('resolveTtsActions 从 MIoT 规格解析 play-text 与音量', () => {
  const spec = {
    services: [
      {
        iid: 2,
        type: 'urn:miot-spec-v2:service:speaker:0000781C:xiaomi-oh2:1',
        properties: [
          { iid: 1, type: 'urn:miot-spec-v2:property:volume:00000013:xiaomi-oh2:1' },
          { iid: 2, type: 'urn:miot-spec-v2:property:mute:00000040:xiaomi-oh2:1' },
        ],
      },
      {
        iid: 5,
        type: 'urn:miot-spec-v2:service:intelligent-speaker:0000789B:xiaomi-oh2:1',
        properties: [{ iid: 1, type: 'urn:miot-spec-v2:property:text-content:000000FA:xiaomi-oh2:1' }],
        actions: [
          { iid: 3, type: 'urn:miot-spec-v2:action:play-text:00002841:xiaomi-oh2:1', in: [1] },
        ],
      },
    ],
  };
  assert.deepEqual(resolveTtsActions(spec), {
    siid: 5,
    aiid: 3,
    piid: 1,
    volume: { siid: 2, piid: 1 },
    mute: { siid: 2, piid: 2 },
  });
  assert.equal(resolveTtsActions({ services: [] }), null);
});

test('buildAnnounceText 拼接前后缀并限制长度', () => {
  assert.equal(buildAnnounceText({ prefix: '叮咚，', suffix: '时间到了' }, '第一节上课'), '叮咚，第一节上课时间到了');
  assert.equal(buildAnnounceText({}, '午休开始'), '午休开始');
  assert.equal(buildAnnounceText({}, ''), '提示');
  assert.ok(buildAnnounceText({ prefix: '一'.repeat(20), suffix: '二'.repeat(20) }, '名'.repeat(80)).length <= 120);
});

test('normalizeXiaomiTts 清理非法值', () => {
  assert.deepEqual(normalizeXiaomiTts(null), { enabled: false, dids: [], prefix: '', suffix: '', channel: 'mina' });
  assert.deepEqual(
    normalizeXiaomiTts({ enabled: true, dids: ['a', 'a', 3, ''], prefix: ' 前沿 ', suffix: '后' }),
    { enabled: true, dids: ['a'], prefix: '前沿', suffix: '后', channel: 'mina' },
  );
});

test('normalizeState 保留并修复 xiaomiTts 设置', () => {
  const state = normalizeState({ settings: { xiaomiTts: { enabled: true, dids: ['x', 'x'], prefix: 'p' } } });
  assert.deepEqual(state.settings.xiaomiTts, { enabled: true, dids: ['x'], prefix: 'p', suffix: '', channel: 'mina' });
});

test('createState 默认 xiaomiTts 不与常量共享引用', () => {
  const a = createState();
  const b = createState();
  a.settings.xiaomiTts.dids.push('x');
  assert.deepEqual(b.settings.xiaomiTts.dids, []);
});

test('normalizeConfig 校验账号与设备', () => {
  assert.equal(normalizeConfig(null), null);
  assert.equal(normalizeConfig({ account: {}, devices: [] }), null);
  const config = normalizeConfig({
    account: { userId: 1, passToken: 'token' },
    devices: [
      { did: 'did-1', name: '小米音箱', model: 'xiaomi.wifispeaker.oh2', siid: 5, aiid: 3, piid: 1, volume: { siid: 2, piid: 1 } },
      { did: '', name: '坏设备', siid: 5, aiid: 3 },
    ],
  });
  assert.ok(config);
  assert.equal(config.devices.length, 1);
  assert.equal(config.devices[0].did, 'did-1');
  assert.deepEqual(config.devices[0].volume, { siid: 2, piid: 1 });
  assert.deepEqual(config.devices[0].mute, { siid: 2, piid: 2 });
});

/* ------------------------------------------------------------------ */
/* 调度器：语音播报通道                                                */
/* ------------------------------------------------------------------ */

function makeSchedulerHarness({ tts = true, dryRun = false, muteAll = false, localFallback = false, speakers = [] } = {}) {
  const state = createState();
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  state.schedules.push({
    id: 'sched-tts-1',
    name: '第一节上课',
    time,
    days: [],
    bellId: 'builtin-notice',
    type: 'notice',
    enabled: true,
    targets: ['all'],
    volume: null,
    remark: '',
  });
  state.speakers.push(...speakers);
  state.settings.xiaomiTts = { enabled: tts, dids: [], prefix: '', suffix: '' };
  state.settings.dryRun = dryRun;
  state.settings.muteAll = muteAll;
  state.settings.localFallback = localFallback;
  const store = {
    state,
    commit() {},
  };
  const played = [];
  const announced = [];
  const player = {
    play: async () => {
      played.push(1);
      return { results: [] };
    },
  };
  const xiaomiTts = {
    status: () => ({ configured: true }),
    announce: async (text) => {
      announced.push(text);
      return {
        ok: true,
        text,
        results: [{ did: 'did-1', name: '小米音箱', ok: true, detail: '已发送播报', tookMs: 10 }],
        detail: `已播报：${text}`,
      };
    },
  };
  const scheduler = createScheduler({ store, player, xiaomiTts });
  return { state, store, scheduler, played, announced };
}

test('调度器：无音箱、没开本机兜底且开启语音播报时只发 TTS，不产生无音箱失败日志', async () => {
  const { scheduler, played, announced, state } = makeSchedulerHarness();
  const fired = await scheduler.tick(new Date());
  assert.equal(fired.length, 1);
  assert.equal(played.length, 0);
  assert.deepEqual(announced, ['第一节上课']);
  const log = state.logs.find((item) => item.title.includes('语音播报'));
  assert.ok(log);
  assert.equal(log.result, 'ok');
  assert.equal(state.logs.some((item) => item.title.includes('播放失败')), false);
});

test('调度器：无音箱但开启本机声卡兜底时，到点同时播音频与语音播报', async () => {
  const { scheduler, played, announced } = makeSchedulerHarness({ localFallback: true });
  const fired = await scheduler.tick(new Date());
  assert.equal(fired.length, 1);
  assert.equal(played.length, 1);
  assert.deepEqual(announced, ['第一节上课']);
});
test('调度器：有音箱时音频与语音播报都执行', async () => {
  const { scheduler, played, announced } = makeSchedulerHarness({
    speakers: [{ id: 'spk-local', name: '本机声卡', protocol: 'local', enabled: true }],
  });
  await scheduler.tick(new Date());
  assert.equal(played.length, 1);
  assert.deepEqual(announced, ['第一节上课']);
});

test('调度器：全局静音时不发语音播报', async () => {
  const { scheduler, played, announced, state } = makeSchedulerHarness({ muteAll: true });
  const fired = await scheduler.tick(new Date());
  assert.deepEqual(fired, []);
  assert.equal(played.length, 0);
  assert.equal(announced.length, 0);
  const log = state.logs.find((item) => item.detail.includes('全局静音'));
  assert.ok(log);
});

test('调度器：模拟模式只记 skip 日志，不发语音播报', async () => {
  const { scheduler, announced, state } = makeSchedulerHarness({ dryRun: true });
  await scheduler.tick(new Date());
  assert.equal(announced.length, 0);
  const log = state.logs.find((item) => item.title.includes('语音播报'));
  assert.ok(log);
  assert.equal(log.result, 'skip');
});

test('setMiotProperty/getMiotProperty 的 params 必须是数组（否则云端报 data type not valid）', async () => {
  const calls = [];
  const client = {
    request: async (uri, data) => {
      calls.push({ uri, data });
      return { code: 0, result: [{ code: 0, value: 55 }] };
    },
  };
  await setMiotProperty(client, { did: 'did-1', siid: 2, piid: 1, value: 60 });
  await getMiotProperty(client, { did: 'did-1', siid: 2, piid: 2 });
  assert.deepEqual(calls[0], {
    uri: '/miotspec/prop/set',
    data: { params: [{ did: 'did-1', siid: 2, piid: 1, value: 60 }] },
  });
  assert.deepEqual(calls[1], {
    uri: '/miotspec/prop/get',
    data: { params: [{ did: 'did-1', siid: 2, piid: 2 }] },
  });
  assert.equal(await getMiotProperty(client, { did: 'did-1', siid: 2, piid: 2 }), 55);
});

test('setMiotProperty 遇到设备级错误码时抛错', async () => {
  const client = { request: async () => ({ code: 0, result: [{ code: -704220043 }] }) };
  await assert.rejects(() => setMiotProperty(client, { did: 'd', siid: 2, piid: 1, value: 60 }), /属性设置失败/);
});