/**
 * HTTP API 封装（契约 §7）
 * - 统一附带 X-Token
 * - 401：清除 token 并通知应用显示登录页
 * - 错误统一抛出 ApiError（中文 message），由调用方 Toast
 */

import { storageGet, storageRemove, storageSet } from './util.js';
import { store } from './store.js';

const TOKEN_KEY = 'tm_token';

export class ApiError extends Error {
  constructor(message, code = 'UNKNOWN', status = 0, payload = null) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.payload = payload;
  }
}

export const token = {
  get() {
    return storageGet(TOKEN_KEY, '') || '';
  },
  set(value) {
    storageSet(TOKEN_KEY, value);
    store.auth.hasToken = Boolean(value);
  },
  clear() {
    storageRemove(TOKEN_KEY);
    store.auth.hasToken = false;
  },
};

let unauthorizedHandler = null;

/** 注册 401 处理函数（应用层用来显示登录页） */
export function onUnauthorized(handler) {
  unauthorizedHandler = handler;
}

/**
 * 基础请求
 * @param {string} path
 * @param {{method?:string, body?:any, auth?:boolean, handle401?:boolean, timeoutMs?:number, headers?:object, rawBody?:boolean, cache?:string}} options
 */
export async function apiFetch(path, options = {}) {
  const {
    method = 'GET',
    body,
    headers = {},
    timeoutMs = 20000,
    rawBody = false,
    cache = 'no-store',
  } = options;
  const auth = options.auth !== false;
  const handle401 = options.handle401 !== undefined ? options.handle401 : auth;

  const headerMap = { ...headers };
  const currentToken = token.get();
  if (auth && currentToken) headerMap['X-Token'] = currentToken;

  let payload;
  if (body !== undefined && body !== null) {
    if (rawBody || body instanceof Blob || body instanceof ArrayBuffer || typeof body === 'string') {
      payload = body;
    } else {
      headerMap['Content-Type'] = 'application/json; charset=utf-8';
      payload = JSON.stringify(body);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: headerMap,
      body: payload,
      signal: controller.signal,
      cache,
      credentials: 'same-origin',
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new ApiError('请求超时，请检查与服务器的连接', 'TIMEOUT', 0);
    }
    throw new ApiError('无法连接中控服务，请确认服务器已启动且在同一局域网', 'NETWORK', 0);
  } finally {
    clearTimeout(timer);
  }

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const errorInfo = data && data.error ? data.error : null;
    if (response.status === 401 && handle401) {
      token.clear();
      if (unauthorizedHandler) unauthorizedHandler();
    }
    throw new ApiError(
      errorInfo?.message || `请求失败（HTTP ${response.status}）`,
      errorInfo?.code || `HTTP_${response.status}`,
      response.status,
      data,
    );
  }

  return data;
}

/** SSE 地址（token 通过 query 传递，契约 §8） */
export function eventsUrl(clientId) {
  const params = new URLSearchParams();
  params.set('clientId', clientId);
  const currentToken = token.get();
  if (currentToken) params.set('token', currentToken);
  return `/api/events?${params.toString()}`;
}

/** 下载备份（需要鉴权头，因此不能直接用 <a href>） */
export async function downloadBackup() {
  const headers = {};
  const currentToken = token.get();
  if (currentToken) headers['X-Token'] = currentToken;
  const response = await fetch('/api/backup', { headers, cache: 'no-store' });
  if (!response.ok) {
    let message = '导出备份失败';
    try {
      const data = await response.json();
      if (data?.error?.message) message = data.error.message;
    } catch {
      /* 忽略 */
    }
    if (response.status === 401) {
      token.clear();
      if (unauthorizedHandler) unauthorizedHandler();
    }
    throw new ApiError(message, 'BACKUP_FAILED', response.status);
  }
  return response.blob();
}

/** 上传铃声（XHR 以获取进度） */
export function uploadBell(file, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const name = encodeURIComponent(file.name || 'upload.mp3');
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/bells/upload?name=${name}`, true);
    const currentToken = token.get();
    if (currentToken) xhr.setRequestHeader('X-Token', currentToken);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.timeout = 120000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      if (xhr.status === 401) {
        token.clear();
        if (unauthorizedHandler) unauthorizedHandler();
      }
      const message = data?.error?.message || `上传失败（HTTP ${xhr.status}）`;
      reject(new ApiError(message, data?.error?.code || 'UPLOAD_FAILED', xhr.status, data));
    };
    xhr.onerror = () => reject(new ApiError('上传失败，请检查网络连接', 'NETWORK', 0));
    xhr.ontimeout = () => reject(new ApiError('上传超时，请重试', 'TIMEOUT', 0));
    xhr.send(file);
  });
}

/** 全部接口方法（与契约 §7.3 一一对应） */
export const api = {
  // 鉴权
  health: () => apiFetch('/api/health', { auth: false }),
  auth: () => apiFetch('/api/auth', { auth: false }),
  login: (pin) => apiFetch('/api/login', {
    method: 'POST',
    body: { pin },
    auth: false,
    handle401: false,
  }),

  // 快照 / SSE / presence
  state: () => apiFetch('/api/state'),
  presence: (clientId, platform, name) => apiFetch('/api/presence', {
    method: 'POST',
    body: { clientId, platform, name },
    timeoutMs: 8000,
  }),
  presenceLeave: (clientId) => apiFetch('/api/presence/leave', {
    method: 'POST',
    body: { clientId },
    timeoutMs: 5000,
  }),

  // 设置
  patchSettings: (patch) => apiFetch('/api/settings', { method: 'PATCH', body: patch }),
  setPin: (pin, currentPin) => apiFetch('/api/settings/pin', {
    method: 'POST',
    body: currentPin !== undefined ? { pin, currentPin } : { pin },
  }),

  // 小爱云端语音播报
  xiaomiStatus: () => apiFetch('/api/xiaomi/status'),
  xiaomiTest: (text = '', dids = null) => apiFetch('/api/xiaomi/test', {
    method: 'POST',
    body: Array.isArray(dids) && dids.length ? { text, dids } : { text },
    timeoutMs: 30000,
  }),

  // 实时喊话状态（在线播放端/说话端、HTTPS 是否就绪）
  talkStatus: () => apiFetch('/api/talk/status'),

  // 远程访问（Cloudflare Tunnel 外网控制）
  // 说明：start 后端最长等待 30 秒才返回 504，这里给 45 秒余量；
  //       install 需要从 GitHub 下载约 55MB，给 5 分钟超时。
  tunnelStatus: () => apiFetch('/api/tunnel', { timeoutMs: 12000 }),
  tunnelUpdateSettings: (patch) => apiFetch('/api/tunnel/settings', {
    method: 'PATCH',
    body: patch,
    timeoutMs: 20000,
  }),
  tunnelStart: () => apiFetch('/api/tunnel/start', {
    method: 'POST',
    body: {},
    timeoutMs: 45000,
  }),
  tunnelStop: () => apiFetch('/api/tunnel/stop', {
    method: 'POST',
    body: {},
    timeoutMs: 20000,
  }),
  tunnelInstall: () => apiFetch('/api/tunnel/install', {
    method: 'POST',
    body: {},
    timeoutMs: 300000,
  }),

  // 作息表
  createSchedule: (payload) => apiFetch('/api/schedules', { method: 'POST', body: payload }),
  updateSchedule: (id, payload) => apiFetch(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  deleteSchedule: (id) => apiFetch(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  bulkSchedules: (payload) => apiFetch('/api/schedules/bulk', { method: 'POST', body: payload }),
  templateSchedules: (template, replace = false) => apiFetch('/api/schedules/template', {
    method: 'POST',
    body: { template, replace },
  }),

  // 作息表：校验 / 按节次生成 / AI 调整
  audit: () => apiFetch('/api/audit'),
  timetablePreview: (config) => apiFetch('/api/timetable/preview', { method: 'POST', body: { config } }),
  timetableApply: (config, mode = 'replace') => apiFetch('/api/timetable/apply', {
    method: 'POST',
    body: { config, mode },
  }),
  aiStatus: () => apiFetch('/api/ai/status'),
  aiUpdateSettings: (patch) => apiFetch('/api/ai/settings', { method: 'PATCH', body: patch }),
  aiTest: (overrides) => apiFetch('/api/ai/test', {
    method: 'POST',
    body: overrides && typeof overrides === 'object' ? overrides : {},
    timeoutMs: 40000,
  }),
  aiParse: (instruction) => apiFetch('/api/ai/parse', {
    method: 'POST',
    body: { instruction },
    timeoutMs: 60000,
  }),
  aiApply: (operations) => apiFetch('/api/ai/apply', { method: 'POST', body: { operations } }),
  aiUndo: () => apiFetch('/api/ai/undo', { method: 'POST', body: {} }),

  // 铃声
  uploadBell,
  renameBell: (id, name) => apiFetch(`/api/bells/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }),
  deleteBell: (id) => apiFetch(`/api/bells/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // 音箱
  discoverSpeakers: (timeoutMs = 3500) => apiFetch('/api/speakers/discover', {
    method: 'POST',
    body: { timeoutMs },
    timeoutMs: Math.max(timeoutMs + 8000, 15000),
  }),
  probeSpeaker: (host, port) => apiFetch('/api/speakers/probe', {
    method: 'POST',
    body: { host, port },
    timeoutMs: 30000,
  }),
  addSpeaker: (payload) => apiFetch('/api/speakers', { method: 'POST', body: payload }),
  updateSpeaker: (id, patch) => apiFetch(`/api/speakers/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  deleteSpeaker: (id) => apiFetch(`/api/speakers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  checkSpeaker: (id) => apiFetch(`/api/speakers/${encodeURIComponent(id)}/check`, {
    method: 'POST',
    body: {},
    timeoutMs: 20000,
  }),
  speakerVolume: (id, volume) => apiFetch(`/api/speakers/${encodeURIComponent(id)}/volume`, { method: 'POST', body: { volume } }),
  testSpeaker: (id) => apiFetch(`/api/speakers/${encodeURIComponent(id)}/test`, {
    method: 'POST',
    body: {},
    timeoutMs: 30000,
  }),

  // 播放
  play: (payload) => apiFetch('/api/play', { method: 'POST', body: payload, timeoutMs: 40000 }),
  stop: (targets) => apiFetch('/api/stop', {
    method: 'POST',
    body: targets ? { targets } : {},
    timeoutMs: 30000,
  }),
  setVolume: (volume, targets) => apiFetch('/api/volume', {
    method: 'POST',
    body: targets ? { volume, targets } : { volume },
    timeoutMs: 30000,
  }),

  // 日历
  putCalendar: (payload) => apiFetch('/api/calendar', { method: 'PUT', body: payload }),

  // 日志
  getLogs: (limit = 200) => apiFetch(`/api/logs?limit=${encodeURIComponent(limit)}`),
  clearLogs: () => apiFetch('/api/logs', { method: 'DELETE' }),

  // 备份
  backup: () => apiFetch('/api/backup'),
  importBackup: (state) => apiFetch('/api/backup', { method: 'POST', body: { state } }),
};
