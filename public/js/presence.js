/**
 * 在线中控台设备（presence）
 * 契约 §7.3：POST /api/presence 每 15s 心跳；离开时 POST /api/presence/leave。
 * 设备列表由服务端通过 SSE state 事件（runtime.clients）下发。
 */

import { api, token } from './api.js';
import { storageGet, storageSet, uid } from './util.js';

const CLIENT_KEY = 'tm_clientId';

/** 获取（或创建）本机客户端 id：c-xxxxxxxx */
export function getClientId() {
  let id = storageGet(CLIENT_KEY, '');
  if (!id || !/^c-[a-z0-9]+$/i.test(id)) {
    id = uid('c').replace('c-', 'c-').slice(0, 12);
    if (!/^c-/.test(id)) id = `c-${id}`;
    storageSet(CLIENT_KEY, id);
  }
  return id;
}

/** UA -> platform（windows / android / ios / macos / linux / other） */
export function detectPlatform() {
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  if (/windows/i.test(ua)) return 'windows';
  if (/macintosh|mac os x/i.test(ua)) return 'macos';
  if (/linux/i.test(ua)) return 'linux';
  return 'other';
}

/** 平台中文名 */
export function platformLabel(platform) {
  switch (String(platform || '').toLowerCase()) {
    case 'windows': return 'Windows';
    case 'android': return 'Android';
    case 'ios': return 'iOS';
    case 'macos': return 'macOS';
    case 'linux': return 'Linux';
    default: return '其他设备';
  }
}

function detectBrowserName() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/Chrome\//.test(ua) && !/Chromium\//.test(ua)) return 'Chrome';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return '浏览器';
}

/** 本机展示名称，例如 “Chrome · Windows” */
export function detectClientName() {
  return `${detectBrowserName()} · ${platformLabel(detectPlatform())}`;
}

let heartbeatTimer = null;
let stopped = true;
let leaveBound = false;

function sendBeat(clientId, platform, name) {
  // 心跳失败静默处理（服务端重启期间不刷屏），401 由 apiFetch 统一处理
  api.presence(clientId, platform, name).catch(() => {});
}

function sendLeave(clientId) {
  const currentToken = token.get();
  const headers = { 'Content-Type': 'application/json' };
  if (currentToken) headers['X-Token'] = currentToken;
  try {
    fetch('/api/presence/leave', {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientId }),
      keepalive: true,
      cache: 'no-store',
    }).catch(() => {});
  } catch {
    /* 忽略 */
  }
}

/**
 * 启动 presence 心跳
 * @param {{clientId:string, platform?:string, name?:string}} options
 * @returns {() => void} 停止函数
 */
export function startPresence({ clientId, platform, name } = {}) {
  if (!clientId) return () => {};
  stopPresence();
  stopped = false;
  const platformValue = platform || detectPlatform();
  const nameValue = name || detectClientName();

  sendBeat(clientId, platformValue, nameValue);
  heartbeatTimer = setInterval(() => {
    if (!stopped) sendBeat(clientId, platformValue, nameValue);
  }, 15000);

  if (!leaveBound) {
    leaveBound = true;
    window.addEventListener('pagehide', () => {
      if (heartbeatTimer) sendLeave(clientId);
    });
  }
  document.addEventListener('visibilitychange', onVisibility);
  return stopPresence;
}

function onVisibility() {
  if (document.visibilityState === 'visible' && !stopped && heartbeatTimer) {
    // 回到前台立即补一次心跳，避免被服务端判定离线
    document.dispatchEvent(new CustomEvent('tm-presence-resume'));
  }
}

/** 停止 heartbeat 并尝试告知服务端离开 */
export function stopPresence() {
  stopped = true;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}
