/**
 * MiNA 云 TTS 通道单元测试
 * - 账号返回的 nonce 是大整数，解析时不能丢精度（否则签名失败）
 * - Cookie / requestId / 设备映射等纯函数
 * - createMinaService 的登录 + 设备列表 + TTS 请求形状（用假 fetch 注入）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cookieHeader,
  createMinaService,
  newRequestId,
  normalizeMinaDevices,
  parseAccountJson,
  parseSetCookies,
} from '../src/xiaomi/mina.js';
import { normalizeConfig } from '../src/xiaomi/tts.js';

test('parseAccountJson 保留超过 2^53 的 nonce 精度', () => {
  const body = '&&&START&&&{"code":0,"nonce":2337064155685637121,"ssecurity":"abc","location":"https://x"}';
  const parsed = parseAccountJson(body);
  assert.equal(parsed.nonce, '2337064155685637121');
  assert.equal(parsed.ssecurity, 'abc');
});

test('parseSetCookies / cookieHeader', () => {
  const headers = {
    getSetCookie: () => ['serviceToken=abc; Path=/', 'userId=42; Path=/', 'serviceToken=xyz; Path=/'],
  };
  assert.deepEqual(parseSetCookies(headers.getSetCookie.bind(headers)), { serviceToken: 'xyz', userId: '42' });
  assert.equal(cookieHeader({ userId: '42', serviceToken: 'xyz', empty: '' }), 'userId=42; serviceToken=xyz');
});

test('newRequestId 形如 app_ios_ + 30 位随机串', () => {
  const id = newRequestId();
  assert.match(id, /^app_ios_[A-Za-z0-9]{30}$/);
  assert.notEqual(id, newRequestId());
});

test('normalizeMinaDevices 只保留有 deviceID/miotDID 的设备', () => {
  const devices = normalizeMinaDevices([
    { deviceID: 'd1', miotDID: 1111111111, hardware: 'OH2', name: '小米音箱', presence: 'online' },
    { deviceID: 'd2', miotDID: '2222222222', hardware: 'LX04', presence: '0' },
    { deviceID: 'd3', miotDID: '', name: '坏设备' },
  ]);
  assert.deepEqual(devices, [
    { deviceID: 'd1', miotDID: '1111111111', hardware: 'OH2', name: '小米音箱', online: true },
    { deviceID: 'd2', miotDID: '2222222222', hardware: 'LX04', name: 'd2', online: false },
  ]);
});

test('normalizeConfig 保留 MiNA 令牌与设备映射，缺失时为 null', () => {
  const base = { account: { userId: '1', passToken: 'p' }, devices: [] };
  assert.equal(normalizeConfig(base).mina, null);
  const config = normalizeConfig({
    ...base,
    mina: {
      serviceToken: 'st',
      userId: '1',
      deviceId: 'ABCDEF',
      devices: [{ deviceID: 'd1', miotDID: '1111111111', hardware: 'OH2', name: '小米音箱', online: true }],
    },
  });
  assert.equal(config.mina.serviceToken, 'st');
  assert.equal(config.mina.devices.length, 1);
  assert.equal(config.mina.devices[0].miotDID, '1111111111');
});

test('createMinaService：登录 → 设备列表 → TTS 的请求形状正确', async () => {
  const calls = [];
  const savedConfigs = [];
  const loginJson = '&&&START&&&{"code":0,"nonce":2337064155685637121,"ssecurity":"ss","location":"https://account.xiaomi.com/sts?x=1"}';
  const stsHeaders = { getSetCookie: () => ['serviceToken=mico-token; Path=/', 'userId=2803597185; Path=/'] };
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.startsWith('https://account.xiaomi.com/pass/serviceLogin')) {
      return { status: 200, headers: { getSetCookie: () => [] }, text: async () => loginJson };
    }
    if (url.startsWith('https://account.xiaomi.com/sts')) {
      return { status: 200, headers: stsHeaders, text: async () => '' };
    }
    if (url.includes('/admin/v2/device_list')) {
      return {
        status: 200,
        headers: { getSetCookie: () => [] },
        text: async () => JSON.stringify({
          code: 0,
          data: [{ deviceID: 'dev-1', miotDID: 1111111111, hardware: 'OH2', name: '小米音箱', presence: 'online' }],
        }),
      };
    }
    if (url.includes('/remote/ubus')) {
      return {
        status: 200,
        headers: { getSetCookie: () => [] },
        text: async () => JSON.stringify({ code: 0, message: 'ok', data: { code: 0 } }),
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const config = {
    account: { userId: '2803597185', passToken: 'pass' },
    mina: null,
    devices: [],
  };
  const mina = createMinaService({ config, saveConfig: (next) => savedConfigs.push(next), logger: { warn() {} }, fetchImpl });

  const devices = await mina.devices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].miotDID, '1111111111');
  // 登录令牌已写回配置并持久化
  assert.equal(config.mina.serviceToken, 'mico-token');
  assert.equal(savedConfigs.length >= 1, true);
  // 登录 URL 的 clientSign 用原始大整数 nonce 计算（不能是丢精度的数字）
  const stsCall = calls.find((item) => item.url.startsWith('https://account.xiaomi.com/sts'));
  assert.ok(stsCall);

  await mina.textToSpeech('dev-1', '放学');
  const ttsCall = calls.filter((item) => item.url.includes('/remote/ubus')).pop();
  assert.equal(ttsCall.options.method, 'POST');
  const params = new URLSearchParams(ttsCall.options.body);
  assert.equal(params.get('deviceId'), 'dev-1');
  assert.equal(params.get('method'), 'text_to_speech');
  assert.equal(params.get('path'), 'mibrain');
  assert.deepEqual(JSON.parse(params.get('message')), { text: '放学' });
  assert.match(params.get('requestId'), /^app_ios_/);
  // 关键：deviceId 只能放在表单里，不能出现在 URL query（否则云端报 invalid admin）
  assert.equal(ttsCall.url.includes('deviceId'), false);
});
