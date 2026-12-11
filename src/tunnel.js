/**
 * 远程访问：cloudflared 隧道进程管理（契约 §7.5 / docs/remote-access.md）
 *
 * 设计要点：
 * - 只支持「出站」连接：cloudflared 主动连 Cloudflare 边缘，不需要公网 IP、路由器映射或防火墙入站规则；
 * - 两种模式：named（固定域名，用户在 Cloudflare 控制台建隧道拿 token）/ quick（临时地址，每次启动都变）；
 * - 必须已启用 PIN 才允许启动（否则任何人拿到地址都能打铃），未启用时 start 直接返回 PIN_REQUIRED；
 * - 默认不自动启动：由用户在设置页手动开启，进程异常退出时自动重连 3 次后放弃；
 * - token 只落盘到 <dataDir>/tunnel.json（0600），任何 status/API 都不回显；
 * - cloudflared 输出走 ring buffer，status 里只给最近 20 行，且 token 打码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const TUNNEL_STATES = Object.freeze({
  IDLE: 'idle',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  ERROR: 'error',
});

export const TUNNEL_MODES = Object.freeze(['named', 'quick']);
export const TUNNEL_DEFAULT_MODE = 'named';

const CONFIG_FILE = 'tunnel.json';
const MAX_TOKEN_LEN = 512;
const START_TIMEOUT_MS = 30000;
const RETRY_DELAYS_MS = Object.freeze([5000, 20000, 60000]);
const LOG_LIMIT = 200;
const STATUS_LOG_LIMIT = 20;
const MIN_BINARY_BYTES = 5 * 1024 * 1024;

const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const NAMED_CONNECTED_RE = /Registered tunnel connection/i;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/* ------------------------------------------------------------------ */
/* 纯函数（导出供测试）                                                 */
/* ------------------------------------------------------------------ */

/** 规范化隧道域名：去协议头/路径、转小写；空字符串合法（未配置） */
export function normalizeTunnelHostname(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: true, hostname: '' };
  const hostname = text
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .toLowerCase();
  if (!HOSTNAME_RE.test(hostname)) {
    return { ok: false, message: '域名格式不正确，应形如 bell.example.com' };
  }
  return { ok: true, hostname };
}

/** 从 cloudflared 日志行里提取快速隧道地址 */
export function extractQuickTunnelUrl(line) {
  const match = QUICK_URL_RE.exec(String(line ?? ''));
  return match ? match[0] : '';
}

/** 组装 cloudflared 启动参数（导出便于测试/排查） */
export function buildTunnelArgs({ mode, port, token = '' } = {}) {
  const listenPort = Number(port) || 8787;
  if (mode === 'quick') {
    return ['tunnel', '--url', `http://127.0.0.1:${listenPort}`, '--no-autoupdate'];
  }
  return ['tunnel', 'run', '--token', String(token || ''), '--no-autoupdate'];
}

/** 当前平台是否能自动下载 cloudflared；返回下载地址或空字符串 */
export function cloudflaredDownloadUrl(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const map = {
    'win32-x64': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    'win32-arm64': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-arm64.exe',
    'linux-x64': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
    'linux-arm64': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64',
  };
  return map[key] || '';
}

function binaryFileName(platform = process.platform) {
  return platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

function psQuote(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

/**
 * 默认下载实现：
 * - Windows：用 PowerShell 的 Invoke-WebRequest（会自动走系统代理，Node 的 fetch 不会）；
 * - 其它平台：curl（若配置了 HTTPS_PROXY 环境变量则一并使用）。
 * 返回 { ok, message? }。
 */
export async function defaultDownloadCloudflared({ url, targetPath }, { spawnImpl = spawn } = {}) {
  const command = process.platform === 'win32'
    ? [
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ProgressPreference = 'SilentlyContinue'; Invoke-WebRequest -Uri ${psQuote(url)} -OutFile ${psQuote(targetPath)} -UseBasicParsing`,
      ]
    : ['curl', '-L', '--fail', '--silent', '--show-error', '--connect-timeout', '20', '-o', targetPath, url];
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawnImpl(command[0], command.slice(1), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, message: error?.message || '无法启动下载进程' });
      return;
    }
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* 忽略 */
      }
      resolve({ ok: false, message: '下载超时（10 分钟），请检查网络后重试' });
    }, 10 * 60 * 1000);
    proc.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-2000);
    });
    proc.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, message: error?.message || '下载进程启动失败' });
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, message: `下载命令退出（code ${code}）${stderr ? `：${stderr.trim().split('\n').slice(-1)[0]}` : ''}` });
    });
  });
}

/* ------------------------------------------------------------------ */
/* 管理器                                                              */
/* ------------------------------------------------------------------ */

/**
 * @param {{
 *   dataDir: string,
 *   getPort?: () => number,
 *   isPinEnabled?: () => boolean,
 *   logger?: object,
 *   spawnImpl?: Function,
 *   downloadImpl?: Function,
 *   binaryPath?: string,
 *   startTimeoutMs?: number,
 *   retryDelaysMs?: number[],
 *   logLimit?: number,
 *   onEvent?: (type: string, info: object) => void,
 * }} options
 */
export function createTunnelManager({
  dataDir,
  getPort = () => 8787,
  isPinEnabled = () => true,
  logger = console,
  spawnImpl = spawn,
  downloadImpl = null,
  binaryPath = process.env.TIMEMANE_CLOUDFLARED || '',
  startTimeoutMs = START_TIMEOUT_MS,
  retryDelaysMs = RETRY_DELAYS_MS,
  logLimit = LOG_LIMIT,
  onEvent = () => {},
} = {}) {
  if (!dataDir) throw new Error('createTunnelManager 需要 dataDir');

  const configPath = path.join(dataDir, CONFIG_FILE);
  const logLines = [];
  const listeners = [];

  let config = loadConfig();
  let state = TUNNEL_STATES.IDLE;
  let child = null;
  let childPid = 0;
  let url = '';
  let startedAt = null;
  let lastError = '';
  let stopRequested = false;
  let retryCount = 0;
  let startTimer = null;
  let retryTimer = null;
  let exitWaiter = null;

  /* ---------------- 配置 ---------------- */

  function loadConfig() {
    const fallback = { mode: TUNNEL_DEFAULT_MODE, hostname: '', token: '', autoStart: false };
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return fallback;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
    const mode = TUNNEL_MODES.includes(raw.mode) ? raw.mode : fallback.mode;
    const hostname = normalizeTunnelHostname(raw.hostname).hostname || '';
    const token = typeof raw.token === 'string' ? raw.token.trim().slice(0, MAX_TOKEN_LEN) : '';
    const autoStart = raw.autoStart === true;
    return { mode, hostname, token, autoStart };
  }

  function writeConfig() {
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const tmp = `${configPath}.tmp`;
      const payload = JSON.stringify({
        mode: config.mode,
        hostname: config.hostname,
        token: config.token,
        autoStart: Boolean(config.autoStart),
      }, null, 2);
      fs.writeFileSync(tmp, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, configPath);
    } catch (error) {
      logger?.warn?.(`[TimeMane] 保存隧道配置失败：${error?.message || error}`);
    }
  }

  /* ---------------- 日志 ---------------- */

  function maskText(text) {
    const source = String(text ?? '');
    if (!config.token) return source;
    return source.split(config.token).join('***');
  }

  function pushLog(line) {
    const text = maskText(line).replace(/\r$/, '');
    if (!text.trim()) return;
    logLines.push(text.slice(0, 500));
    while (logLines.length > logLimit) logLines.shift();
  }

  function emit(type, info = {}) {
    try {
      onEvent(type, info);
    } catch {
      /* 监听方异常不影响隧道 */
    }
    for (const listener of listeners.slice()) {
      try {
        listener(type, info);
      } catch {
        /* 忽略 */
      }
    }
  }

  /* ---------------- 二进制 ---------------- */

  function resolveBinary() {
    const name = binaryFileName();
    const candidates = [];
    if (binaryPath) candidates.push(binaryPath);
    candidates.push(path.join(dataDir, 'bin', name));
    candidates.push(path.join(path.dirname(dataDir), 'tools', 'bin', name));
    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* 继续找 */
      }
    }
    // PATH 里找（用户可能用 winget/choco 装过）
    const pathValue = process.env.PATH || '';
    for (const dir of pathValue.split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* 继续找 */
      }
    }
    return '';
  }

  async function ensureBinary() {
    const existing = resolveBinary();
    if (existing) return { ok: true, path: existing, bytes: safeSize(existing), already: true };
    const downloadUrl = cloudflaredDownloadUrl();
    if (!downloadUrl) {
      return {
        ok: false,
        code: 'TUNNEL_UNSUPPORTED',
        httpStatus: 409,
        message: `当前平台（${process.platform}/${process.arch}）不支持自动下载 cloudflared，请手动下载后放到 ${path.join(dataDir, 'bin')}`,
      };
    }
    const dir = path.join(dataDir, 'bin');
    const target = path.join(dir, binaryFileName());
    const tmpPath = `${target}.download`;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 目录已存在 */
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* 忽略 */
    }
    pushLog(`[TimeMane] 开始下载 cloudflared（${downloadUrl}）`);
    const downloader = downloadImpl || ((args) => defaultDownloadCloudflared(args, { spawnImpl }));
    let result;
    try {
      result = await downloader({ url: downloadUrl, targetPath: tmpPath });
    } catch (error) {
      result = { ok: false, message: error?.message || '下载失败' };
    }
    if (!result?.ok) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* 忽略 */
      }
      pushLog(`[TimeMane] 下载失败：${result?.message || '网络错误'}`);
      return { ok: false, code: 'TUNNEL_DOWNLOAD_FAILED', httpStatus: 502, message: `下载 cloudflared 失败：${result?.message || '网络错误'}` };
    }
    let size = 0;
    try {
      size = fs.statSync(tmpPath).size;
    } catch {
      size = 0;
    }
    if (size < MIN_BINARY_BYTES) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* 忽略 */
      }
      return { ok: false, code: 'TUNNEL_DOWNLOAD_FAILED', httpStatus: 502, message: `下载的 cloudflared 文件不完整（${formatMb(size)}）` };
    }
    try {
      fs.renameSync(tmpPath, target);
    } catch (error) {
      return { ok: false, code: 'TUNNEL_DOWNLOAD_FAILED', httpStatus: 502, message: `保存 cloudflared 失败：${error?.message || error}` };
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(target, 0o755);
      } catch {
        /* 忽略 */
      }
    }
    pushLog(`[TimeMane] cloudflared 下载完成（${formatMb(size)}）`);
    return { ok: true, path: target, bytes: size };
  }

  /* ---------------- 生命周期 ---------------- */

  function clearTimers() {
    if (startTimer) {
      clearTimeout(startTimer);
      startTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function fail(code, message, httpStatus = 400) {
    return { ok: false, code, message, httpStatus };
  }

  function markRunning(nextUrl) {
    if (state !== TUNNEL_STATES.STARTING && state !== TUNNEL_STATES.RUNNING) return;
    if (nextUrl) url = nextUrl;
    if (state === TUNNEL_STATES.RUNNING) return;
    state = TUNNEL_STATES.RUNNING;
    if (startTimer) {
      clearTimeout(startTimer);
      startTimer = null;
    }
    pushLog(`[TimeMane] 隧道已就绪：${url || '(未知地址)'}`);
    emit('start', { mode: config.mode, url });
  }

  function spawnChild() {
    const bin = resolveBinary();
    if (!bin) {
      state = TUNNEL_STATES.ERROR;
      lastError = '未检测到 cloudflared';
      pushLog(`[TimeMane] ${lastError}`);
      emit('error', { message: lastError });
      return;
    }
    const port = Number(getPort()) || 8787;
    const args = buildTunnelArgs({ mode: config.mode, port, token: config.token });
    let proc;
    try {
      proc = spawnImpl(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      state = TUNNEL_STATES.ERROR;
      lastError = `无法启动 cloudflared：${error?.message || error}`;
      pushLog(`[TimeMane] ${lastError}`);
      emit('error', { message: lastError });
      return;
    }
    child = proc;
    childPid = Number(proc.pid) || 0;
    pushLog(`[TimeMane] 启动 cloudflared（${config.mode}，本地端口 ${port}）`);
    const onChunk = (chunk) => {
      const text = String(chunk ?? '');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        pushLog(line);
        if (config.mode === 'quick') {
          const quickUrl = extractQuickTunnelUrl(line);
          if (quickUrl) markRunning(quickUrl);
        } else if (NAMED_CONNECTED_RE.test(line) && config.hostname) {
          markRunning(`https://${config.hostname}`);
        }
      }
    };
    proc.stdout?.on('data', onChunk);
    proc.stderr?.on('data', onChunk);
    proc.on('error', (error) => {
      lastError = `cloudflared 运行异常：${error?.message || error}`;
      pushLog(`[TimeMane] ${lastError}`);
    });
    proc.on('exit', (code, signal) => {
      const wasChild = child === proc;
      if (wasChild) {
        child = null;
        childPid = 0;
      }
      if (startTimer) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      if (exitWaiter) {
        const resolve = exitWaiter;
        exitWaiter = null;
        resolve();
      }
      if (!wasChild) return;
      handleExit(code, signal);
    });
    if (startTimer) clearTimeout(startTimer);
    startTimer = setTimeout(() => {
      if (state !== TUNNEL_STATES.STARTING) return;
      lastError = `隧道启动超时（${Math.round(startTimeoutMs / 1000)} 秒内未拿到地址），请检查网络或 Cloudflare 配置`;
      pushLog(`[TimeMane] ${lastError}`);
      stopRequested = true;
      killChild();
      state = TUNNEL_STATES.ERROR;
      url = '';
      emit('error', { message: lastError });
    }, startTimeoutMs);
    if (typeof startTimer.unref === 'function') startTimer.unref();
  }

  function handleExit(code, signal) {
    if (state === TUNNEL_STATES.ERROR) return;
    if (stopRequested || state === TUNNEL_STATES.STOPPING) {
      state = TUNNEL_STATES.IDLE;
      url = '';
      return;
    }
    if (state === TUNNEL_STATES.IDLE) return;
    url = '';
    lastError = `cloudflared 已退出（${signal ? `信号 ${signal}` : `code ${code}`}）`;
    pushLog(`[TimeMane] ${lastError}`);
    if (retryCount < retryDelaysMs.length) {
      const delay = retryDelaysMs[retryCount];
      retryCount += 1;
      state = TUNNEL_STATES.STARTING;
      pushLog(`[TimeMane] ${Math.round(delay / 1000)} 秒后自动重连（第 ${retryCount} 次，最多 ${retryDelaysMs.length} 次）`);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (stopRequested) return;
        spawnChild();
      }, delay);
      if (typeof retryTimer.unref === 'function') retryTimer.unref();
      return;
    }
    state = TUNNEL_STATES.ERROR;
    lastError = `隧道多次重连失败，已停止重试：${lastError}`;
    emit('error', { message: lastError });
  }

  function killChild() {
    if (!child) return;
    try {
      child.kill();
    } catch {
      /* 忽略 */
    }
  }

  function stop() {
    stopRequested = true;
    retryCount = 0;
    clearTimers();
    if (!child) {
      state = TUNNEL_STATES.IDLE;
      url = '';
      return { ok: true, status: status() };
    }
    state = TUNNEL_STATES.STOPPING;
    pushLog('[TimeMane] 正在停止 cloudflared…');
    const proc = child;
    return new Promise((resolve) => {
      const done = () => {
        child = null;
        childPid = 0;
        state = TUNNEL_STATES.IDLE;
        url = '';
        startedAt = null;
        pushLog('[TimeMane] 隧道已停止');
        emit('stop', { mode: config.mode });
        resolve({ ok: true, status: status() });
      };
      exitWaiter = done;
      try {
        proc.kill();
      } catch {
        /* 忽略 */
      }
      const force = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* 忽略 */
        }
      }, 4000);
      if (typeof force.unref === 'function') force.unref();
      setTimeout(() => {
        if (exitWaiter === done) {
          exitWaiter = null;
          done();
        }
      }, 6000).unref?.();
    });
  }

  function start() {
    if (state === TUNNEL_STATES.RUNNING || state === TUNNEL_STATES.STARTING) {
      return { ok: true, status: status() };
    }
    if (state === TUNNEL_STATES.STOPPING) {
      return fail('TUNNEL_BUSY', '隧道正在停止，请稍后再试', 409);
    }
    if (!isPinEnabled()) {
      return fail('PIN_REQUIRED', '请先在「设置 → 访问安全」启用 PIN，否则任何人拿到地址都能控制打铃', 409);
    }
    if (!resolveBinary()) {
      return fail('CLOUDFLARED_MISSING', '尚未安装 cloudflared，请先点击「下载 cloudflared」', 409);
    }
    if (config.mode === 'named') {
      if (!config.token) return fail('TUNNEL_TOKEN_MISSING', '固定域名模式需要先在 Cloudflare 控制台创建隧道并填入令牌（token）', 400);
      if (!config.hostname) return fail('TUNNEL_HOSTNAME_MISSING', '固定域名模式需要填写隧道域名（如 bell.example.com）', 400);
    }
    stopRequested = false;
    lastError = '';
    url = '';
    startedAt = new Date().toISOString();
    state = TUNNEL_STATES.STARTING;
    retryCount = 0;
    spawnChild();
    return { ok: true, status: status() };
  }

  function updateConfig(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return fail('INVALID_FIELD', '配置格式不正确', 400);
    }
    const next = { ...config };
    if (Object.prototype.hasOwnProperty.call(patch, 'mode')) {
      const mode = String(patch.mode ?? '').trim();
      if (!TUNNEL_MODES.includes(mode)) return fail('INVALID_FIELD', '模式只能是 named（固定域名）或 quick（快速隧道）', 400);
      next.mode = mode;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'hostname')) {
      const normalized = normalizeTunnelHostname(patch.hostname);
      if (!normalized.ok) return fail('INVALID_FIELD', normalized.message, 400);
      next.hostname = normalized.hostname;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'token')) {
      const token = String(patch.token ?? '').trim();
      if (token.length > MAX_TOKEN_LEN) return fail('INVALID_FIELD', '令牌长度不能超过 512 个字符', 400);
      if (token) next.token = token;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'autoStart')) {
      if (typeof patch.autoStart !== 'boolean') return fail('INVALID_FIELD', 'autoStart 必须是布尔值', 400);
      next.autoStart = patch.autoStart;
    }
    config = next;
    writeConfig();
    return { ok: true, config: publicConfig(), status: status() };
  }

  function publicConfig() {
    return {
      mode: config.mode,
      hostname: config.hostname,
      hasToken: Boolean(config.token),
      autoStart: Boolean(config.autoStart),
    };
  }

  function status() {
    let binary = '';
    try {
      binary = resolveBinary();
    } catch {
      binary = '';
    }
    return {
      supported: Boolean(cloudflaredDownloadUrl()),
      binaryInstalled: Boolean(binary),
      binaryPath: binary,
      pinRequired: Boolean(isPinEnabled()),
      state,
      running: state === TUNNEL_STATES.RUNNING || state === TUNNEL_STATES.STARTING,
      mode: config.mode,
      url: state === TUNNEL_STATES.RUNNING ? url : '',
      startedAt: startedAt || null,
      lastError,
      logTail: logLines.slice(-STATUS_LOG_LIMIT),
      config: publicConfig(),
    };
  }

  function close() {
    stopRequested = true;
    clearTimers();
    killChild();
    state = TUNNEL_STATES.IDLE;
    url = '';
  }

  return {
    start,
    stop,
    status,
    updateConfig,
    ensureBinary,
    close,
    /** 允许外部监听隧道事件（用于写日志） */
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    /** 供测试/排查：当前配置（含 token 明文，仅内部使用） */
    getConfig: () => ({ ...config }),
    resolveBinary,
  };
}

function safeSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function formatMb(bytes) {
  return `${(Number(bytes || 0) / 1024 / 1024).toFixed(1)}MB`;
}
