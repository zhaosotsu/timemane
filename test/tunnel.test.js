/**
 * src/tunnel.js 单元测试：配置校验、状态机、日志打码、自动重连、下载。
 * 运行：node --test test/tunnel.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  buildTunnelArgs,
  cloudflaredDownloadUrl,
  createTunnelManager,
  extractQuickTunnelUrl,
  normalizeTunnelHostname,
} from '../src/tunnel.js';

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'timemane-tunnel-'));
}

function binaryName() {
  return process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

/** 在临时 dataDir 里放一个假 cloudflared 文件，让 resolveBinary 能找到 */
function installFakeBinary(dir, { name = binaryName() } = {}) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, name);
  fs.writeFileSync(target, 'fake-cloudflared');
  return target;
}

/** 假 spawn：返回可手动 emit 的进程对象，并记录调用参数 */
function createFakeSpawn() {
  const calls = [];
  function spawnImpl(bin, args) {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 5000 + calls.length;
    proc.bin = bin;
    proc.args = args;
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      setTimeout(() => proc.emit('exit', 0, null), 1);
    };
    calls.push(proc);
    return proc;
  }
  return { spawnImpl, calls };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeManager(dir, overrides = {}) {
  const fake = createFakeSpawn();
  const manager = createTunnelManager({
    dataDir: dir,
    getPort: () => 8787,
    isPinEnabled: () => true,
    logger: { warn() {}, error() {}, log() {} },
    spawnImpl: fake.spawnImpl,
    ...overrides,
  });
  return { manager, fake };
}

/* ------------------------------------------------------------------ */
/* 纯函数                                                              */
/* ------------------------------------------------------------------ */

test('normalizeTunnelHostname 规范化与校验', () => {
  assert.deepEqual(normalizeTunnelHostname(''), { ok: true, hostname: '' });
  assert.deepEqual(normalizeTunnelHostname('  '), { ok: true, hostname: '' });
  assert.deepEqual(normalizeTunnelHostname('https://Bell.Example.com/#/x'), { ok: true, hostname: 'bell.example.com' });
  assert.deepEqual(normalizeTunnelHostname('bell.example.com:443'), { ok: true, hostname: 'bell.example.com' });
  assert.equal(normalizeTunnelHostname('not a domain').ok, false);
  assert.equal(normalizeTunnelHostname('localhost').ok, false);
  assert.equal(normalizeTunnelHostname('-bad.example.com').ok, false);
});

test('extractQuickTunnelUrl 只抓 trycloudflare 地址', () => {
  assert.equal(
    extractQuickTunnelUrl('INF |  https://quiet-river-1234.trycloudflare.com  |'),
    'https://quiet-river-1234.trycloudflare.com',
  );
  assert.equal(extractQuickTunnelUrl('INF Registered tunnel connection'), '');
  assert.equal(extractQuickTunnelUrl('https://example.com'), '');
});

test('buildTunnelArgs 区分 quick / named', () => {
  assert.deepEqual(buildTunnelArgs({ mode: 'quick', port: 9000 }), [
    'tunnel',
    '--url',
    'http://127.0.0.1:9000',
    '--no-autoupdate',
  ]);
  assert.deepEqual(buildTunnelArgs({ mode: 'named', port: 8787, token: 'tkn' }), [
    'tunnel',
    'run',
    '--token',
    'tkn',
    '--no-autoupdate',
  ]);
});

test('cloudflaredDownloadUrl 平台映射', () => {
  assert.match(cloudflaredDownloadUrl('win32', 'x64'), /cloudflared-windows-amd64\.exe$/);
  assert.match(cloudflaredDownloadUrl('linux', 'arm64'), /cloudflared-linux-arm64$/);
  assert.equal(cloudflaredDownloadUrl('darwin', 'arm64'), '');
});

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

test('配置：非法值拒绝、token 不回显、落盘可重读', () => {
  const dir = makeDir();
  const { manager } = makeManager(dir);

  const initial = manager.status();
  assert.equal(initial.state, 'idle');
  assert.equal(initial.mode, 'named');
  assert.equal(initial.config.hasToken, false);
  assert.equal(initial.config.autoStart, false);

  // autoStart 校验与持久化
  assert.equal(manager.updateConfig({ autoStart: 'yes' }).code, 'INVALID_FIELD');
  const autoSaved = manager.updateConfig({ autoStart: true });
  assert.equal(autoSaved.ok, true);
  assert.equal(autoSaved.status.config.autoStart, true);

  assert.equal(manager.updateConfig({ mode: 'bogus' }).code, 'INVALID_FIELD');
  assert.equal(manager.updateConfig({ hostname: 'not a domain' }).code, 'INVALID_FIELD');
  assert.equal(manager.updateConfig({ token: 'x'.repeat(513) }).code, 'INVALID_FIELD');

  const saved = manager.updateConfig({ mode: 'named', hostname: 'Bell.Example.com', token: 'secret-token' });
  assert.equal(saved.ok, true);
  assert.equal(saved.status.config.hostname, 'bell.example.com');
  assert.equal(saved.status.config.hasToken, true);
  assert.equal(saved.status.config.token, undefined);
  assert.equal(manager.status().config.token, undefined);
  assert.equal(JSON.stringify(manager.status()).includes('secret-token'), false);

  // 空 token 表示不修改
  manager.updateConfig({ token: '' });
  assert.equal(manager.getConfig().token, 'secret-token');

  // 配置落盘，被新实例读到
  const reloaded = createTunnelManager({
    dataDir: dir,
    isPinEnabled: () => true,
    logger: { warn() {} },
  });
  assert.equal(reloaded.getConfig().token, 'secret-token');
  assert.equal(reloaded.getConfig().hostname, 'bell.example.com');
  assert.equal(reloaded.getConfig().autoStart, true);
  reloaded.close();
  manager.close();
});

/* ------------------------------------------------------------------ */
/* start 的前置校验                                                     */
/* ------------------------------------------------------------------ */

test('start：未启用 PIN 时拒绝启动', () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager, fake } = makeManager(dir, { isPinEnabled: () => false });
  const result = manager.start();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PIN_REQUIRED');
  assert.equal(result.httpStatus, 409);
  assert.equal(fake.calls.length, 0);
  manager.close();
});

test('start：未安装 cloudflared 时拒绝启动', () => {
  const dir = makeDir();
  const { manager, fake } = makeManager(dir);
  const result = manager.start();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CLOUDFLARED_MISSING');
  assert.equal(fake.calls.length, 0);
  manager.close();
});

test('start：固定域名模式缺少令牌 / 域名时拒绝', () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager } = makeManager(dir);
  manager.updateConfig({ mode: 'named', hostname: 'bell.example.com', token: '' });
  const noToken = manager.start();
  assert.equal(noToken.code, 'TUNNEL_TOKEN_MISSING');

  manager.updateConfig({ mode: 'named', hostname: '', token: 'tkn' });
  const noHostname = manager.start();
  assert.equal(noHostname.code, 'TUNNEL_HOSTNAME_MISSING');
  manager.close();
});

/* ------------------------------------------------------------------ */
/* 状态机                                                              */
/* ------------------------------------------------------------------ */

test('quick 模式：解析 trycloudflare 地址后进入 running', async () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager, fake } = makeManager(dir);
  manager.updateConfig({ mode: 'quick' });

  const started = manager.start();
  assert.equal(started.ok, true);
  assert.equal(started.status.state, 'starting');
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0].args.slice(0, 2), ['tunnel', '--url']);

  fake.calls[0].stderr.emit('data', Buffer.from('INF |  https://alpha-beta-1234.trycloudflare.com  |\n'));
  await delay(5);
  const status = manager.status();
  assert.equal(status.state, 'running');
  assert.equal(status.running, true);
  assert.equal(status.url, 'https://alpha-beta-1234.trycloudflare.com');
  assert.ok(status.logTail.some((line) => line.includes('trycloudflare.com')));
  manager.close();
});

test('named 模式：Registered tunnel connection 后使用配置域名', async () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager, fake } = makeManager(dir);
  manager.updateConfig({ mode: 'named', hostname: 'bell.example.com', token: 'tkn' });

  manager.start();
  assert.deepEqual(fake.calls[0].args.slice(0, 3), ['tunnel', 'run', '--token']);
  fake.calls[0].stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=0\n'));
  await delay(5);
  const status = manager.status();
  assert.equal(status.state, 'running');
  assert.equal(status.url, 'https://bell.example.com');
  manager.close();
});

test('启动超时进入 error 状态', async () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager } = makeManager(dir, { startTimeoutMs: 40, retryDelaysMs: [] });
  manager.updateConfig({ mode: 'quick' });
  manager.start();
  await delay(90);
  const status = manager.status();
  assert.equal(status.state, 'error');
  assert.match(status.lastError, /超时/);
  manager.close();
});

test('stop 后回到 idle 且记录未运行', async () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager, fake } = makeManager(dir);
  manager.updateConfig({ mode: 'quick' });
  manager.start();
  fake.calls[0].stderr.emit('data', Buffer.from('https://stop-me-1234.trycloudflare.com\n'));
  await delay(5);
  assert.equal(manager.status().state, 'running');

  const stopped = await manager.stop();
  assert.equal(stopped.ok, true);
  assert.equal(manager.status().state, 'idle');
  assert.equal(manager.status().url, '');
  assert.equal(manager.status().running, false);
  manager.close();
});

test('异常退出按延迟自动重连一次', async () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager, fake } = makeManager(dir, { retryDelaysMs: [15] });
  manager.updateConfig({ mode: 'quick' });
  manager.start();

  fake.calls[0].emit('exit', 1, null);
  await delay(5);
  assert.equal(manager.status().state, 'starting');
  await delay(40);
  assert.equal(fake.calls.length, 2);
  fake.calls[1].stderr.emit('data', Buffer.from('https://retry-ok-1234.trycloudflare.com\n'));
  await delay(5);
  const status = manager.status();
  assert.equal(status.state, 'running');
  assert.equal(status.url, 'https://retry-ok-1234.trycloudflare.com');
  manager.close();
});

test('logTail 中的 token 会被打码', async () => {
  const dir = makeDir();
  installFakeBinary(dir);
  const { manager, fake } = makeManager(dir);
  manager.updateConfig({ mode: 'named', hostname: 'bell.example.com', token: 'super-secret' });
  manager.start();
  fake.calls[0].stderr.emit('data', Buffer.from('INF token=super-secret connecting...\n'));
  await delay(5);
  const status = manager.status();
  const joined = status.logTail.join('\n');
  assert.ok(joined.includes('***'));
  assert.equal(joined.includes('super-secret'), false);
  manager.close();
});

/* ------------------------------------------------------------------ */
/* 下载                                                                */
/* ------------------------------------------------------------------ */

test('ensureBinary：注入下载器写文件成功', async () => {
  const dir = makeDir();
  const payload = Buffer.alloc(6 * 1024 * 1024, 7);
  let downloadedTo = '';
  const { manager } = makeManager(dir, {
    downloadImpl: async ({ targetPath }) => {
      downloadedTo = targetPath;
      fs.writeFileSync(targetPath, payload);
      return { ok: true };
    },
  });
  const result = await manager.ensureBinary();
  assert.equal(result.ok, true);
  assert.equal(fs.statSync(result.path).size, payload.length);
  assert.ok(downloadedTo.endsWith('.download'));
  assert.equal(manager.status().binaryInstalled, true);
  manager.close();
});

test('ensureBinary：下载文件不完整时报错并清理', async () => {
  const dir = makeDir();
  const { manager } = makeManager(dir, {
    downloadImpl: async ({ targetPath }) => {
      fs.writeFileSync(targetPath, Buffer.alloc(1024));
      return { ok: true };
    },
  });
  const result = await manager.ensureBinary();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TUNNEL_DOWNLOAD_FAILED');
  assert.equal(manager.status().binaryInstalled, false);
  manager.close();
});

test('ensureBinary：平台不支持时给出 UNSUPPORTED', async () => {
  const dir = makeDir();
  const { manager } = makeManager(dir);
  if (cloudflaredDownloadUrl()) {
    // 当前平台支持下载时跳过（Windows/Linux 均支持）
    manager.close();
    return;
  }
  const result = await manager.ensureBinary();
  assert.equal(result.code, 'TUNNEL_UNSUPPORTED');
  manager.close();
});
