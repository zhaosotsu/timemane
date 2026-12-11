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

// 测试里不要触发「恢复/最小化接收端窗口」的 Windows 脚本（避免影响本机真实接收端窗口）
process.env.TIMEMANE_NO_WINDOW_HELPER = '1';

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

/** 发起一次原始 WebSocket 升级请求，返回 HTTP 状态码（101 = 握手成功，成功后立即断开） */
function rawUpgrade(pathname, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: instance.port,
      path: pathname,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...extraHeaders,
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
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

  // 本机回环地址的接收端（play/view）免 token：开机自启的接收端浏览器没有登录态
  const localPlay = await connectTalk('role=play&name=local&clientId=loopback-play');
  await waitFor(() => localPlay.messages.some((m) => m.type === 'welcome'));
  localPlay.ws.close();
  const localView = await connectTalk('role=view&name=local&clientId=loopback-view');
  await waitFor(() => localView.messages.some((m) => m.type === 'welcome'));
  localView.ws.close();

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

test('接收端免 token 通道：非本机页面来源被拒绝，本机页面放行', async () => {
  // 接收端电脑上打开的恶意网页不能用 ws://127.0.0.1 免鉴权偷看/偷听
  for (const role of ['play', 'view']) {
    const evil = await rawUpgrade(`/ws/talk?role=${role}&clientId=evil-${role}`, {
      Origin: 'http://evil.example',
    });
    assert.equal(evil, 403);
  }
  const local = await rawUpgrade('/ws/talk?role=play&clientId=local-origin', {
    Origin: `http://127.0.0.1:${instance.port}`,
  });
  assert.equal(local, 101);
  await sleep(120);
});

test('摄像头直播：view 收到 WebM 分片，中途加入补发初始化段', async () => {
  const view1 = await connectTalk('role=view&name=view1&clientId=v1');
  await waitFor(() => view1.messages.some((m) => m.type === 'welcome'));
  const camera = await connectTalk('role=camera&name=%E6%89%8B%E6%9C%BA%E6%91%84%E5%83%8F%E5%A4%B4&clientId=cam1');
  await waitFor(() => camera.messages.some((m) => m.type === 'welcome'));

  // 接收端能看到摄像头在线
  await waitFor(() => view1.messages.some((m) => m.type === 'presence' && m.status.cameraOnline));

  camera.ws.send(JSON.stringify({ type: 'start', mime: 'video/webm;codecs=vp8,opus', width: 640, height: 360 }));
  await waitFor(() => view1.messages.some(
    (m) => m.type === 'presence' && m.status.live?.mime === 'video/webm;codecs=vp8,opus',
  ));

  const init = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
  const chunk2 = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 5, 6, 7, 8]);
  camera.ws.send(init);
  camera.ws.send(chunk2);
  await waitFor(() => view1.binaries.length >= 2);
  assert.deepEqual(view1.binaries[0], init);
  assert.deepEqual(view1.binaries[1], chunk2);

  // 直播中途才加入的接收端：先收 live-init（第一片，含解码初始化段），再收后续帧
  const view2 = await connectTalk('role=view&name=view2&clientId=v2');
  const initMessage = await waitFor(() => view2.messages.find((m) => m.type === 'live-init'));
  assert.equal(initMessage.mime, 'video/webm;codecs=vp8,opus');
  assert.deepEqual(Buffer.from(initMessage.data, 'base64'), init);

  const chunk3 = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 9, 9, 9]);
  camera.ws.send(chunk3);
  await waitFor(() => view2.binaries.some((buffer) => buffer.equals(chunk3)));

  const status = await getStatus();
  assert.equal(status.live?.mime, 'video/webm;codecs=vp8,opus');
  assert.ok(status.viewers >= 2);
  assert.ok(status.stats.liveFramesIn >= 3);

  // 结束直播 → 接收端看到 live 变回 null
  camera.ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor(() => view1.messages.some((m) => m.type === 'presence' && m.status.live === null));

  camera.ws.close();
  view1.ws.close();
  view2.ws.close();
  await sleep(150);
  const finalStatus = await getStatus();
  assert.equal(finalStatus.live, null);
  assert.equal(finalStatus.cameraOnline, false);
});

test('摄像头直播：同一时间只允许一台设备直播', async () => {
  const first = await connectTalk('role=camera&name=first&clientId=cam-a');
  await waitFor(() => first.messages.some((m) => m.type === 'welcome'));

  const second = await connectTalk('role=camera&name=second&clientId=cam-b');
  const busy = await waitFor(() => second.messages.find((m) => m.type === 'error'));
  assert.equal(busy.code, 'LIVE_BUSY');

  second.ws.close();
  await sleep(120);
  // 第一台仍可正常开始/停止直播
  first.ws.send(JSON.stringify({ type: 'start', mime: 'video/webm', width: 320, height: 240 }));
  await waitFor(() => first.messages.some((m) => m.type === 'presence' && m.status.live));
  first.ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor(() => first.messages.some((m) => m.type === 'presence' && m.status.live === null));
  first.ws.close();
  await sleep(120);
});

test('接收端：声音是否已开启会同步到状态接口', async () => {
  const play = await connectTalk('role=play&name=receiver&clientId=rx-audio');
  await waitFor(() => play.messages.some((m) => m.type === 'welcome'));

  play.ws.send(JSON.stringify({ type: 'audio-state', ready: true }));
  let status = await getStatus();
  for (let i = 0; i < 40 && status.listenersReady < 1; i += 1) {
    await sleep(50);
    status = await getStatus();
  }
  assert.ok(status.listenersReady >= 1);

  play.ws.send(JSON.stringify({ type: 'audio-state', ready: false }));
  for (let i = 0; i < 40; i += 1) {
    await sleep(50);
    status = await getStatus();
    if (status.listenersReady === 0) break;
  }
  assert.equal(status.listenersReady, 0);
  play.ws.close();
  await sleep(120);
});
