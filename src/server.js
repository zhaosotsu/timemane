/**
 * TimeMane 服务入口
 * - 创建 HTTP 服务：/api/* 交给 api.js；静态资源与音频（Range/HEAD）在此处理
 * - 作为主模块运行时自动启动（PORT 默认 8787，DATA_DIR 默认 <root>/data）
 * - SIGINT/SIGTERM 优雅退出：停调度 → 关 SSE → flush state → close server
 */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ASSETS_BELLS_DIR, loadBellCatalog, ROOT_DIR } from './core/catalog.js';
import { createStore, addLog } from './store.js';
import { createAuth } from './auth.js';
import { createSseHub } from './sse.js';
import { createPresence } from './presence.js';
import { createPlayer } from './player/index.js';
import { getLanIps, getPrimaryLanIp } from './net.js';
import { createApi } from './api.js';
import { createMdnsResponder, MDNS_NAME_DEFAULT } from './mdns.js';
import { acceptWebSocket, rejectUpgrade } from './ws.js';
import { createTalkHub } from './talk.js';
import { createTunnelManager } from './tunnel.js';

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function mimeTypeOf(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    return String(pkg.version || '1.0.0');
  } catch {
    return '1.0.0';
  }
}

const VERSION = readVersion();

/* ------------------------------------------------------------------ */
/* 静态资源工具                                                        */
/* ------------------------------------------------------------------ */

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const body = String(text);
  try {
    if (!res.headersSent) {
      res.writeHead(status, {
        'Content-Type': contentType,
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
    }
    res.end(body);
  } catch {
    /* 客户端已断开 */
  }
}

/** 将 URL 相对路径安全解析到 baseDir 内（防目录穿越），非法返回 null */
function safeResolve(baseDir, relativePath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0')) return null;
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, decoded);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

/** 是否为本机回环地址（127.0.0.1 / ::1）：本机接收端免 PIN 连接喊话/直播通道 */
function isLoopbackAddress(address) {
  const value = String(address || '').toLowerCase();
  return value === '::1' || value === '::ffff:127.0.0.1' || value.startsWith('127.');
}

/**
 * 回环地址免 token 的接收端连接，还要求浏览器 Origin 也是本机页面：
 * 否则接收端电脑上打开的任意恶意网页都能用 ws://127.0.0.1:8787 免鉴权偷看摄像头画面 / 偷听喊话。
 * 非浏览器客户端（本机脚本、测试）通常不带 Origin，维持原来的行为。
 */
function isLocalBrowserOrigin(origin, req) {
  if (!origin) return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') return false;
  const localPort = Number(req.socket?.localPort) || 0;
  const originPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  return !localPort || originPort === localPort;
}

function parseRangeHeader(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match) return null;
  const [, startText, endText] = match;
  if (startText === '' && endText === '') return null;
  if (startText === '') {
    const suffix = Number(endText);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startText);
  const end = endText === '' ? size - 1 : Number(endText);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

/**
 * 发送文件（支持 HEAD 与单区间 Range 206）
 * @returns {boolean} 是否已处理
 */
function serveFile(req, res, filePath, { cacheControl = 'public, max-age=300', contentType = null } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const size = stat.size;
  const type = contentType || mimeTypeOf(filePath);
  const method = String(req.method || 'GET').toUpperCase();
  const baseHeaders = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'Last-Modified': stat.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
  };

  let start = 0;
  let end = size > 0 ? size - 1 : 0;
  let partial = false;
  const rangeHeader = req.headers.range;
  if (rangeHeader && size > 0) {
    const range = parseRangeHeader(rangeHeader, size);
    if (!range) {
      try {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
        res.end();
      } catch {
        /* 忽略 */
      }
      return true;
    }
    start = range.start;
    end = range.end;
    partial = true;
  }

  const length = size === 0 ? 0 : end - start + 1;
  try {
    res.writeHead(partial ? 206 : 200, {
      ...baseHeaders,
      ...(partial ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      'Content-Length': length,
    });
  } catch {
    return true;
  }
  if (method === 'HEAD' || size === 0) {
    try {
      res.end();
    } catch {
      /* 忽略 */
    }
    return true;
  }
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {
      /* 忽略 */
    }
  });
  stream.pipe(res);
  return true;
}

/* ------------------------------------------------------------------ */
/* 创建服务                                                            */
/* ------------------------------------------------------------------ */

/**
 * 读取 <data>/certs 下的 HTTPS 证书（有 PFX 用 PFX，否则用 PEM 的 key + crt）
 * @param {string} dataDir
 * @returns {object|null} https.createServer 的证书选项
 */
function loadHttpsOptions(dataDir) {
  const certDir = path.join(dataDir, 'certs');
  const pfxPath = path.join(certDir, 'server.pfx');
  const passPath = path.join(certDir, 'pfx-pass.txt');
  const keyPath = path.join(certDir, 'server.key');
  const certPath = path.join(certDir, 'server.crt');
  try {
    if (fs.existsSync(pfxPath)) {
      const passphrase = fs.existsSync(passPath) ? fs.readFileSync(passPath, 'utf8').trim() : '';
      return { pfx: fs.readFileSync(pfxPath), passphrase };
    }
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    }
  } catch (error) {
    console.error('[TimeMane] 读取 HTTPS 证书失败：', error?.message || error);
  }
  return null;
}

/**
 * 创建 TimeMane 服务（不自动监听，除非 listen 完成）
 * @param {{port?:number, host?:string, dataDir?:string, autoDiscover?:boolean, httpsPort?:number|null}} [options]
 * @returns {Promise<object>}
 */
export async function createServer({
  port = 0,
  host = '0.0.0.0',
  dataDir = null,
  autoDiscover = null,
  tickMs = 1000,
  extraPorts = [],
  httpsPort = null,
} = {}) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : path.join(ROOT_DIR, 'data');
  const catalog = loadBellCatalog();

  const store = createStore({ dataDir: resolvedDataDir, catalogBells: catalog.bells });
  store.load();

  const serverInfo = {
    version: VERSION,
    node: process.version,
    platform: process.platform,
    port: Number(port) || 0,
    lanIp: '',
    lanIps: [],
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
  };

  let api = null;
  let closed = false;

  const sse = createSseHub();
  const presence = createPresence({
    onChange: () => {
      try {
        api?.broadcastState('presence');
      } catch {
        /* 忽略 */
      }
    },
  });
  const auth = createAuth(store);

  // 远程访问（可选）：cloudflared 隧道，必须已启用 PIN 才能启动；默认手动开启。
  const tunnel = createTunnelManager({
    dataDir: resolvedDataDir,
    getPort: () => serverInfo.port || Number(port) || 8787,
    isPinEnabled: () => Boolean(store.state?.settings?.pinHash),
    onEvent: (type, info) => {
      if (closed) return;
      const message = String(info?.message || '').trim();
      try {
        if (type === 'start') {
          console.log(`[TimeMane] 远程访问已就绪：${info?.url || '(地址未知)'}（手机流量可打开，登录需 PIN）`);
          addLog(store, {
            type: 'system',
            level: 'info',
            result: 'ok',
            title: '远程访问已就绪',
            detail: `隧道地址：${info?.url || '(地址未知)'}`,
            source: 'system',
          });
          store.commit({ reason: 'mutation' });
          return;
        }
        if (type === 'stop') {
          addLog(store, {
            type: 'system',
            level: 'info',
            result: 'ok',
            title: '远程访问已停止',
            detail: 'cloudflared 隧道已停止',
            source: 'system',
          });
          store.commit({ reason: 'mutation' });
          return;
        }
        if (type === 'error') {
          console.warn(`[TimeMane] 远程访问异常：${message}`);
          addLog(store, {
            type: 'system',
            level: 'warn',
            result: 'fail',
            title: '远程访问异常',
            detail: message.slice(0, 300) || 'cloudflared 隧道异常',
            source: 'system',
          });
          store.commit({ reason: 'mutation' });
        }
      } catch {
        /* 忽略 */
      }
    },
  });

  // 实时喊话 / 摄像头直播：手机麦克风或摄像头 → 服务器（只转发二进制帧）→ 电脑接收端
  const talk = createTalkHub({
    logger: console,
    onEvent: (type, info) => {
      if (closed) return;
      if (type !== 'talk-start' && type !== 'talk-stop' && type !== 'live-start' && type !== 'live-stop') return;
      try {
        const started = type === 'talk-start' || type === 'live-start';
        const isLive = type === 'live-start' || type === 'live-stop';
        addLog(store, {
          type: 'play',
          level: 'info',
          result: 'ok',
          title: isLive
            ? (started ? '摄像头直播开始' : '摄像头直播结束')
            : (started ? '实时喊话开始' : '实时喊话结束'),
          detail: started
            ? `${info.name || (isLive ? '手机摄像头' : '手机麦克风')}${isLive ? '开始直播' : '开始说话'}（电脑接收端 ${info.listeners} 台在线）`
            : `${info.name || (isLive ? '手机摄像头' : '手机麦克风')}${isLive ? '结束直播' : '结束说话'}`,
          source: 'manual',
        });
        store.commit({ reason: 'mutation' });
        if (isLive) scheduleReceiverWindow(started ? 'show' : 'hide');
      } catch {
        /* 记录日志失败不影响喊话 */
      }
    },
  });

  /** 处理 /ws/talk 的 WebSocket 升级（HTTP 与 HTTPS 共用） */
  function handleTalkUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(String(req.url || '/'), 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, '请求地址无效');
      return;
    }
    if (url.pathname !== '/ws/talk') {
      rejectUpgrade(socket, 404, '未知的 WebSocket 路径');
      return;
    }
    const role = url.searchParams.get('role') || 'talk';
    // 本机接收端（127.0.0.1）连 play/view 免 PIN：开机自启的接收端浏览器配置文件里没有登录态。
    const localReceiver = (role === 'play' || role === 'view')
      && isLoopbackAddress(req.socket?.remoteAddress);
    if (localReceiver && !isLocalBrowserOrigin(req.headers?.origin, req)) {
      rejectUpgrade(socket, 403, '接收端连接来源不被允许');
      return;
    }
    if (!localReceiver && !auth.verifyRequest(req)) {
      rejectUpgrade(socket, 401, '需要登录后使用实时喊话/直播');
      return;
    }
    const conn = acceptWebSocket(req, socket, head);
    if (!conn) {
      rejectUpgrade(socket, 400, '不是合法的 WebSocket 请求');
      return;
    }
    talk.attach(conn, {
      role,
      name: url.searchParams.get('name') || '',
      clientId: url.searchParams.get('clientId') || '',
    });
  }

  /**
   * 摄像头直播开始/结束时唤起或收起「接收端」窗口（仅 Windows）。
   * 接收端由 tools/receiver.ps1 以 kiosk 全屏窗口启动并最小化；
   * 直播开始 → 恢复窗口（全屏）；直播结束 → 重新最小化，桌面恢复。
   * 收起动作延迟 1.5 秒：手机切换摄像头 / 旋转屏幕时是「stop→start」快速重开，
   * 避免接收端窗口先缩小再全屏闪一下。
   * 非 Windows、未安装接收端、或测试环境（TIMEMANE_NO_WINDOW_HELPER=1）时静默跳过。
   * @param {'show'|'hide'} action
   */
  let receiverWindowTimer = null;
  function scheduleReceiverWindow(action) {
    if (action === 'show') {
      if (receiverWindowTimer) {
        clearTimeout(receiverWindowTimer);
        receiverWindowTimer = null;
      }
      toggleReceiverWindow('show');
      return;
    }
    if (receiverWindowTimer) clearTimeout(receiverWindowTimer);
    receiverWindowTimer = setTimeout(() => {
      receiverWindowTimer = null;
      toggleReceiverWindow('hide');
    }, 1500);
    if (typeof receiverWindowTimer.unref === 'function') receiverWindowTimer.unref();
  }

  function toggleReceiverWindow(action) {
    if (process.platform !== 'win32') return;
    if (process.env.TIMEMANE_NO_WINDOW_HELPER === '1') return;
    const script = path.join(ROOT_DIR, 'tools', 'receiver-window.ps1');
    if (!fs.existsSync(script)) return;
    const powershell = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    try {
      const child = spawn(
        powershell,
        [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
          '-File', script,
          '-Action', action,
          '-StateFile', path.join(resolvedDataDir, 'receiver-window.state'),
        ],
        // 注意：不要用 detached:true —— Windows 上 detach 出来的 PowerShell 找不到桌面窗口，
        // 会把「恢复全屏」静默做失败；unref() 已足够让服务器退出时不被子进程拖住。
        { stdio: 'ignore', windowsHide: true },
      );
      child.on('error', (error) => {
        console.warn('[TimeMane] 接收端窗口控制失败：', error?.message || error);
      });
      child.unref();
    } catch (error) {
      console.warn('[TimeMane] 接收端窗口控制失败：', error?.message || error);
    }
  }

  const player = createPlayer({
    store,
    getAudioBaseUrl: () => {
      const ip = serverInfo.lanIp || '127.0.0.1';
      return `http://${ip}:${serverInfo.port}`;
    },
  });
  api = createApi({ store, sse, presence, auth, player, serverInfo, tickMs, dataDir: resolvedDataDir, talk, tunnel });

  function uploadDirOf() {
    return path.join(resolvedDataDir, 'bells', 'uploads');
  }

  function serveIndex(req, res) {
    const indexPath = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(indexPath)) {
      serveFile(req, res, indexPath, { cacheControl: 'no-cache, no-store, must-revalidate' });
      return;
    }
    sendText(
      res,
      503,
      '前端界面尚未就绪：public/index.html 不存在。\n请稍后刷新，或先通过 /api/* 接口调试后端。',
    );
  }

  function handleStatic(req, res, url) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, '不支持的请求方法');
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname || '/');
    } catch {
      sendText(res, 400, '请求地址无法解码');
      return;
    }

    if (pathname === '/' || pathname === '') {
      serveIndex(req, res);
      return;
    }

    if (pathname.startsWith('/audio/builtin/')) {
      const relative = pathname.slice('/audio/builtin/'.length);
      const filePath = safeResolve(ASSETS_BELLS_DIR, relative);
      if (!filePath) {
        sendText(res, 403, '非法的音频路径');
        return;
      }
      if (!serveFile(req, res, filePath, { cacheControl: 'public, max-age=300' })) {
        sendText(res, 404, '音频文件不存在');
      }
      return;
    }

    if (pathname.startsWith('/audio/upload/')) {
      const relative = pathname.slice('/audio/upload/'.length);
      const filePath = safeResolve(uploadDirOf(), relative);
      if (!filePath) {
        sendText(res, 403, '非法的音频路径');
        return;
      }
      if (!serveFile(req, res, filePath, { cacheControl: 'public, max-age=300' })) {
        sendText(res, 404, '音频文件不存在');
      }
      return;
    }

    const relativePath = pathname.replace(/^\/+/, '');
    const filePath = safeResolve(PUBLIC_DIR, relativePath);
    if (filePath && fs.existsSync(filePath)) {
      let isFile = false;
      try {
        isFile = fs.statSync(filePath).isFile();
      } catch {
        isFile = false;
      }
      if (isFile) {
        const isIndex = path.basename(filePath).toLowerCase() === 'index.html';
        serveFile(req, res, filePath, {
          cacheControl: isIndex ? 'no-cache, no-store, must-revalidate' : 'public, max-age=300',
        });
        return;
      }
    }

    // 无扩展名的 SPA 路由回退到 index.html
    if (!path.posix.extname(pathname)) {
      serveIndex(req, res);
      return;
    }
    sendText(res, 404, '资源不存在');
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      sendText(res, 400, '请求地址无效');
      return;
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      await api.handle(req, res, url);
      return;
    }
    handleStatic(req, res, url);
  }

  function requestListener(req, res) {
    Promise.resolve(handleRequest(req, res)).catch((error) => {
      console.error('[TimeMane] 请求处理异常', error);
      if (!res.headersSent) sendText(res, 500, '服务器内部错误');
      else {
        try {
          res.end();
        } catch {
          /* 忽略 */
        }
      }
    });
  }

  function attachClientError(target) {
    target.on('clientError', (error, socket) => {
      try {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {
        /* 忽略 */
      }
    });
  }

  function createHttpServerInstance() {
    const instance = http.createServer(requestListener);
    attachClientError(instance);
    instance.on('upgrade', handleTalkUpgrade);
    return instance;
  }

  function listenOn(target, listenPort) {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        target.removeListener('error', onError);
        reject(error);
      };
      target.once('error', onError);
      target.listen(listenPort, host, () => {
        target.removeListener('error', onError);
        resolve();
      });
    });
  }

  function closeHttpServer(target) {
    return new Promise((resolve) => {
      try {
        target.close(() => resolve());
      } catch {
        resolve();
      }
      try {
        target.closeAllConnections?.();
      } catch {
        /* 忽略 */
      }
      const timer = setTimeout(resolve, 1500);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  const server = createHttpServerInstance();
  await listenOn(server, Number(port) || 0);

  const address = server.address();
  serverInfo.port = address && typeof address === 'object' ? address.port : Number(port) || 0;
  serverInfo.lanIps = getLanIps();
  serverInfo.lanIp = getPrimaryLanIp();

  // 额外端口（例如 80）：同一套接口的别名监听，方便用 http://timemane.local 这种短地址访问。
  // 失败（被占用/无权限）只记录，不影响主端口。
  const extraServers = [];
  const servedExtraPorts = [];
  for (const rawExtraPort of Array.isArray(extraPorts) ? extraPorts : []) {
    const extraPort = Number(rawExtraPort);
    if (!Number.isInteger(extraPort) || extraPort <= 0 || extraPort > 65535) continue;
    if (extraPort === serverInfo.port) continue;
    const extraServer = createHttpServerInstance();
    try {
      await listenOn(extraServer, extraPort);
      extraServers.push(extraServer);
      servedExtraPorts.push(extraPort);
    } catch {
      try {
        extraServer.close();
      } catch {
        /* 忽略 */
      }
    }
  }
  serverInfo.extraPorts = servedExtraPorts;

  // 可选 HTTPS：浏览器只在「安全上下文」里允许使用麦克风（http://局域网IP 不允许）。
  // 证书由 tools/make-cert.ps1 生成到 <data>/certs（PFX 或 PEM 均可），默认 HTTPS 端口 8443。
  let httpsServer = null;
  const wantedHttpsPort = httpsPort === null || httpsPort === undefined
    ? Number(process.env.HTTPS_PORT) || 8443
    : Number(httpsPort);
  const httpsOptions = loadHttpsOptions(resolvedDataDir);
  if (httpsOptions && Number.isInteger(wantedHttpsPort) && wantedHttpsPort > 0 && wantedHttpsPort !== serverInfo.port) {
    try {
      httpsServer = https.createServer(httpsOptions, requestListener);
      attachClientError(httpsServer);
      httpsServer.on('upgrade', handleTalkUpgrade);
      await listenOn(httpsServer, wantedHttpsPort);
      serverInfo.httpsPort = wantedHttpsPort;
      serverInfo.httpsReady = true;
    } catch (error) {
      console.error('[TimeMane] HTTPS 启动失败（手机麦克风将不可用）：', error?.message || error);
      try {
        httpsServer?.close();
      } catch {
        /* 忽略 */
      }
      httpsServer = null;
    }
  }
  if (!serverInfo.httpsReady) serverInfo.httpsReady = false;

  api.startScheduler({ tickMs });

  // 远程访问：配置里勾选了「随服务器自动启动」时自动拉起隧道（必须先启用 PIN，否则为安全跳过多）
  try {
    if (tunnel.getConfig().autoStart) {
      if (!store.state?.settings?.pinHash) {
        console.warn('[TimeMane] 远程访问未自动启动：已勾选自动启动但尚未启用 PIN');
        addLog(store, {
          type: 'system',
          level: 'warn',
          result: 'fail',
          title: '远程访问未自动启动',
          detail: '已勾选「随服务器自动启动」，但尚未启用 PIN；为安全起见已跳过',
          source: 'system',
        });
        store.commit({ reason: 'mutation' });
      } else {
        const started = tunnel.start();
        if (!started.ok) {
          console.warn(`[TimeMane] 远程访问自动启动失败：${started.message || started.code || ''}`);
          addLog(store, {
            type: 'system',
            level: 'warn',
            result: 'fail',
            title: '远程访问自动启动失败',
            detail: String(started.message || started.code || '未知原因').slice(0, 300),
            source: 'system',
          });
          store.commit({ reason: 'mutation' });
        }
      }
    }
  } catch (error) {
    console.error('[TimeMane] 远程访问自动启动异常：', error?.message || error);
  }

  // 启动后自动发现一次音箱（settings.autoDiscover；测试/嵌入可传 autoDiscover:false 关闭）
  if (autoDiscover !== false && store.state.settings.autoDiscover !== false) {
    Promise.resolve()
      .then(async () => {
        if (closed) return;
        const found = await player.discover({ timeoutMs: 2000 });
        if (closed || !found.length) return;
        let added = 0;
        const nowIso = new Date().toISOString();
        for (const item of found) {
          const exists = (store.state.speakers || []).some(
            (speaker) =>
              (item.udn && speaker.udn === item.udn) ||
              (speaker.host === item.host && Number(speaker.port) === Number(item.port)),
          );
          if (exists) continue;
          const id = `spk-${crypto.createHash('sha1').update(String(item.udn || `${item.host}:${item.port}`)).digest('hex').slice(0, 8)}`;
          if ((store.state.speakers || []).some((speaker) => speaker.id === id)) continue;
          store.state.speakers.push({
            id,
            name: item.friendlyName || item.modelName || '小爱音箱',
            location: '',
            protocol: 'dlna',
            host: item.host,
            port: item.port,
            udn: item.udn,
            model: item.modelName,
            friendlyName: item.friendlyName,
            enabled: true,
            volume: null,
            lastSeenAt: nowIso,
            descriptionUrl: item.descriptionUrl,
            controlUrl: '',
            renderingControlUrl: '',
          });
          added += 1;
        }
        if (added > 0 && !closed) {
          addLog(store, {
            type: 'discover',
            level: 'info',
            result: 'ok',
            title: '自动发现音箱',
            detail: `启动后自动发现并添加了 ${added} 台 DLNA 音箱`,
            source: 'system',
          });
          store.commit({ reason: 'mutation' });
        }
      })
      .catch(() => {
        /* 自动发现失败静默处理（不影响服务启动） */
      });
  }

  let closePromise = null;
  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      try {
        api.stopScheduler();
      } catch {
        /* 忽略 */
      }
      try {
        sse.closeAll();
      } catch {
        /* 忽略 */
      }
      try {
        talk.closeAll();
      } catch {
        /* 忽略 */
      }
      try {
        presence.stop();
      } catch {
        /* 忽略 */
      }
      try {
        await player.stop({ silent: true });
      } catch {
        /* 忽略 */
      }
      try {
        player.dispose();
      } catch {
        /* 忽略 */
      }
      try {
        tunnel.close();
      } catch {
        /* 忽略 */
      }
      try {
        store.save();
      } catch (error) {
        console.error('[TimeMane] 退出时保存状态失败：', error?.message || error);
      }
      await Promise.all([server, ...extraServers, ...(httpsServer ? [httpsServer] : [])].map((target) => closeHttpServer(target)));
      for (const extraServer of extraServers) {
        try {
          extraServer.closeAllConnections?.();
        } catch {
          /* 忽略 */
        }
      }
    })();
    return closePromise;
  }

  return {
    server,
    store,
    player,
    api,
    sse,
    presence,
    auth,
    talk,
    tunnel,
    serverInfo,
    port: serverInfo.port,
    extraPorts: servedExtraPorts,
    httpsPort: serverInfo.httpsPort || 0,
    httpsReady: Boolean(serverInfo.httpsReady),
    dataDir: resolvedDataDir,
    close,
  };
}

/* ------------------------------------------------------------------ */
/* 启动横幅 / 主模块                                                   */
/* ------------------------------------------------------------------ */

function printBanner(instance, { mdns = null } = {}) {
  const { store, serverInfo } = instance;
  const state = store.state;
  const speakers = (state.speakers || []).filter((speaker) => speaker.enabled !== false);
  const localCount = speakers.filter((speaker) => speaker.protocol === 'local').length;
  const dlnaCount = speakers.filter((speaker) => speaker.protocol !== 'local').length;
  const extraPorts = Array.isArray(serverInfo.extraPorts) ? serverInfo.extraPorts : [];
  const friendlyHost = mdns?.host || serverInfo.mdnsHost || '';
  const friendlyUrl = friendlyHost ? `http://${friendlyHost}${extraPorts.includes(80) ? '' : `:${serverInfo.port}`}` : '';
  const mode = state.settings.dryRun
    ? '模拟模式（只记日志，不真正发声）'
    : state.settings.muteAll
      ? '真实播放（当前全局静音，到点只记日志）'
      : '真实播放';
  const lines = [
    '',
    '========================================',
    `  TimeMane 校园铃声中控台  v${serverInfo.version}`,
    '========================================',
    `  本机地址：   http://127.0.0.1:${serverInfo.port}`,
    `  局域网地址： http://${serverInfo.lanIp}:${serverInfo.port}   ← 手机/平板用这个`,
  ];
  const extraIps = (serverInfo.lanIps || []).filter((ip) => ip !== serverInfo.lanIp);
  if (extraIps.length) lines.push(`  其他网卡：   ${extraIps.map((ip) => `http://${ip}:${serverInfo.port}`).join('  ')}`);
  if (friendlyHost) {
    lines.push(`  好记地址：   ${friendlyUrl}   ← 同一 WiFi 的电脑/手机`);
    if (extraPorts.includes(80)) lines.push(`               http://${friendlyHost}:${serverInfo.port}`);
  } else {
    lines.push('  好记地址：   未启用（mDNS 不可用，可继续用上面的 IP 地址）');
  }
  if (serverInfo.httpsReady) {
    lines.push(
      `  手机喊话：   https://${serverInfo.lanIp}:${serverInfo.httpsPort}/#/talk   ← 手机麦克风必须用 https`,
      '               （首次打开要点「高级 → 继续前往」信任本机自签名证书）',
    );
  } else {
    lines.push('  手机喊话：   未启用 HTTPS（手机麦克风需要 HTTPS：先运行 tools\\make-cert.ps1 再重启）');
  }
  lines.push(
    speakers.length
      ? `  音箱数量：   ${speakers.length} 台可用（DLNA ${dlnaCount} 台，本机声卡 ${localCount} 台）`
      : state.settings.localFallback
        ? '  音箱数量：   0 台可用 → 到点改用「本机声卡」播放（设置 → 播放与模式 可关）'
        : '  音箱数量：   0 台可用，且本机声卡兜底已关闭 → 到点不会响（请在设置里打开兜底）',
    `  当前模式：   ${mode}`,
    `  数据目录：   ${instance.dataDir}`,
    '  提示：       手机浏览器若把 timemane.local 当成搜索词，请在地址末尾加 /',
    '  按 Ctrl+C 停止服务',
    '========================================',
    '',
  );
  console.log(lines.join('\n'));
}

/**
 * 解析 EXTRA_PORTS：默认尝试 80（让 http://timemane.local 不用写端口）；
 * 设为 0 / off 可关闭；也可写多个端口，如 "8080,8081"。
 * @param {string|undefined} raw
 * @param {number} primaryPort
 * @returns {number[]}
 */
export function parseExtraPorts(raw, primaryPort) {
  const text = raw === undefined || raw === null ? '80' : String(raw).trim();
  if (!text || text === '0' || text.toLowerCase() === 'off') return [];
  const list = text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((item) => Number(item));
  return list.filter((item) => Number.isInteger(item) && item > 0 && item <= 65535 && item !== Number(primaryPort));
}

async function main() {
  const port = Number(process.env.PORT) || 8787;
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : undefined;
  const extraPorts = parseExtraPorts(process.env.EXTRA_PORTS, port);
  const rawHttpsPort = String(process.env.HTTPS_PORT || '').trim();
  const httpsPort = ['0', 'off', 'false', 'no'].includes(rawHttpsPort.toLowerCase())
    ? 0
    : (rawHttpsPort ? Number(rawHttpsPort) : null);

  let instance;
  try {
    instance = await createServer({ port, host: '0.0.0.0', dataDir, extraPorts, httpsPort });
  } catch (error) {
    if (error && error.code === 'EADDRINUSE') {
      console.error(`\n[TimeMane] 端口 ${port} 已被占用！`);
      console.error('  请关闭占用该端口的程序，或改用其他端口，例如：');
      console.error('    PowerShell:  $env:PORT=8899; node src/server.js');
      console.error('    CMD:         set PORT=8899 && node src/server.js');
      process.exit(1);
    }
    if (error && error.code === 'EACCES') {
      console.error(`\n[TimeMane] 没有权限监听端口 ${port}，请更换端口（PORT 环境变量）或以管理员身份运行。`);
      process.exit(1);
    }
    console.error('[TimeMane] 服务启动失败：', error?.message || error);
    process.exit(1);
    return;
  }

  // 可选：强制指定对局域网展示/推送使用的 IPv4（多网卡、虚拟网卡导致自动识别不对时用）
  const forcedLanIp = String(process.env.LAN_IP || '').trim();
  if (forcedLanIp && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(forcedLanIp) && instance.serverInfo) {
    instance.serverInfo.lanIp = forcedLanIp;
    console.log(`[TimeMane] 已按 LAN_IP=${forcedLanIp} 指定局域网 IP（自动识别为 ${instance.serverInfo.lanIp}）`);
  }

  // 本地域名广播：让同一局域网的电脑/手机用 http://timemane.local 访问（零配置，无需改 hosts/DNS）
  let mdns = null;
  const mdnsDisabled = String(process.env.MDNS || '').toLowerCase();
  if (mdnsDisabled === '0' || mdnsDisabled === 'off' || mdnsDisabled === 'false') {
    console.log('[TimeMane] 已按 MDNS=0 关闭本地域名广播。');
  } else {
    mdns = createMdnsResponder({
      name: process.env.MDNS_NAME || MDNS_NAME_DEFAULT,
      logger: (message) => console.log(`[TimeMane] 本地域名：${message}`),
    });
    const started = await mdns.start();
    if (started) {
      instance.serverInfo.mdnsHost = mdns.host;
      instance.serverInfo.mdnsIp = mdns.ip;
    } else {
      mdns = null;
    }
  }

  printBanner(instance, { mdns });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[TimeMane] 收到 ${signal}，正在停止调度、关闭连接并保存状态…`);
    try {
      mdns?.close();
    } catch {
      /* 忽略 */
    }
    try {
      await instance.close();
    } catch (error) {
      console.error('[TimeMane] 关闭服务时出错：', error?.message || error);
    }
    console.log('[TimeMane] 已安全退出。');
    process.exit(0);
  }

  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    const entry = path.resolve(process.argv[1]);
    const self = path.resolve(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error('[TimeMane] 未捕获的启动错误：', error);
    process.exit(1);
  });
}
