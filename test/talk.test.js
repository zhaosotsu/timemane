/**
 * 实时喊话 / WebSocket 集成测试
 * - 真实启动服务（临时端口 + 临时 DATA_DIR）
 * - 用 Node 内置 WebSocket 客户端模拟「手机说话端」与「电脑播放端」
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createServer } from '../src/server.js';

let instance = null;
let dataDir = '';
let baseUrl = '';
let wsBase = '';

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timemane-talk-'));
  instance = await createServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    autoDiscover: false,
    tickMs: 60000,
    httpsPort: 0,
  });
  const port = instance.port;
  baseUrl = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
});

after(async () => {
  if (instance) await instance.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      /* Windows 上偶发占用时忽略 */
    }
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeout = 4000, interval = 40 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error('等待超时');
}

/** 建立一条喊话 WebSocket 连接，返回收集到的消息数组 */
function connectTalk(query) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws/talk?${query}`);
    ws.binaryType = 'arraybuffer';
    const messages = [];
    const binaries = [];
    let opened = false;
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* 忽略 */
      }
      reject(new Error('WebSocket 连接超时'));
    }, 5000);
    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        try {
          messages.push(JSON.parse(event.data));
        } catch {
          /* 忽略非 JSON */
        }
      } else {
        binaries.push(Buffer.from(event.data));
      }
    });
    ws.addEventListener('open', () => {
      opened = true;
      clearTimeout(timer);
      resolve({ ws, messages, binaries });
    });
    ws.addEventListener('error', () => {
      if (!opened) {
        clearTimeout(timer);
        reject(new Error('WebSocket 连接失败'));
      }
    });
  });
}

async function getStatus() {
  const res = await fetch(`${baseUrl}/api/talk/status`);
  assert.equal(res.status, 200);
  return res.json();
}

test('喊话：播放端能收到手机发来的音频帧与状态', async () => {
  const listener = await connectTalk('role=play&name=%E7%94%B5%E8%84%91&clientId=l1');
  await waitFor(() => listener.messages.some((m) => m.type === 'welcome'));

  const talker = await connectTalk('role=talk&name=%E6%89%8B%E6%9C%BA&clientId=t1');
  await waitFor(() => talker.messages.some((m) => m.type === 'welcome'));

  // 播放端应看到说话端上线
  await waitFor(() => listener.messages.some((m) => m.type === 'presence' && m.status.talker));
  // 说话端应看到播放端数量
  const onlineStatus = await waitFor(() => {
    const presences = talker.messages.filter((m) => m.type === 'presence');
    return presences.find((m) => m.status.listeners >= 1);
  });
  assert.ok(onlineStatus.status.listeners >= 1);

  // 开始说话 → 播放端收到 speaking 状态
  talker.ws.send(JSON.stringify({ type: 'start' }));
  await waitFor(() => listener.messages.some((m) => m.type === 'presence' && m.status.talker?.speaking));

  // 发两帧音频 → 播放端原样收到
  const frame1 = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const frame2 = Buffer.from(Array.from({ length: 960 }, (_, index) => index % 256));
  talker.ws.send(frame1);
  talker.ws.send(frame2);
  await waitFor(() => listener.binaries.length >= 2);
  assert.deepEqual(listener.binaries[0], frame1);
  assert.deepEqual(listener.binaries[1], frame2);

  // 停止说话 → 播放端收到 speaking=false
  talker.ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor(() => listener.messages.some(
    (m) => m.type === 'presence' && m.status.talker && m.status.talker.speaking === false,
  ));

  // 说话端断开 → 播放端看到 talker 消失
  talker.ws.close();
  await waitFor(() => listener.messages.some((m) => m.type === 'presence' && m.status.talker === null));

  const status = await getStatus();
  assert.equal(status.listeners, 1);
  assert.equal(status.talker, null);
  assert.ok(status.stats.framesIn >= 2);
  assert.ok(status.stats.framesOut >= 2);
  listener.ws.close();
});

test('喊话：同一时间只允许一台设备说话', async () => {
  const first = await connectTalk('role=talk&name=first&clientId=ta');
  await waitFor(() => first.messages.some((m) => m.type === 'welcome'));

  const second = await connectTalk('role=talk&name=second&clientId=tb');
  const busy = await waitFor(() => second.messages.find((m) => m.type === 'error'));
  assert.equal(busy.code, 'TALKER_BUSY');

  // 关闭第二台后，第一台仍正常
  second.ws.close();
  await sleep(120);
  first.ws.send(JSON.stringify({ type: 'start' }));
  await waitFor(() => first.messages.some((m) => m.type === 'presence' && m.status.talker?.speaking));
  first.ws.close();
  await sleep(120);
  const status = await getStatus();
  assert.equal(status.talker, null);
});

test('喊话：同一设备重连会替换旧连接', async () => {
  const oldOne = await connectTalk('role=talk&name=old&clientId=same-device');
  await waitFor(() => oldOne.messages.some((m) => m.type === 'welcome'));
  const newOne = await connectTalk('role=talk&name=new&clientId=same-device');
  await waitFor(() => newOne.messages.some((m) => m.type === 'welcome'));
  // 旧连接会被服务端关闭
  await waitFor(() => oldOne.ws.readyState === WebSocket.CLOSED, { timeout: 3000 });
  const status = await getStatus();
  assert.equal(status.talker?.name, 'new');
  newOne.ws.close();
  await sleep(120);
});

test('喊话：启用 PIN 后未授权连接被拒绝，带 token 可连接', async () => {
  const setPin = await fetch(`${baseUrl}/api/settings/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }),
  });
  assert.equal(setPin.status, 200);

  // 未带 token 的 WebSocket 升级请求应收到 401
  const unauthorized = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: instance.port,
      path: '/ws/talk?role=talk',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('upgrade', () => resolve(101));
    req.on('error', reject);
    req.end();
  });
  assert.equal(unauthorized, 401);

  // 登录拿 token 后可正常连接
  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  assert.ok(token);
  const authorized = await connectTalk(`role=play&clientId=with-token&token=${encodeURIComponent(token)}`);
  await waitFor(() => authorized.messages.some((m) => m.type === 'welcome'));
  authorized.ws.close();

  // 恢复无 PIN，避免影响其它测试/后续用例
  const reset = await fetch(`${baseUrl}/api/settings/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': token },
    body: JSON.stringify({ pin: '', currentPin: '2468' }),
  });
  assert.equal(reset.status, 200);
});
