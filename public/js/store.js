/**
 * TimeMane 全局状态中心
 * - 服务端快照（state + runtime）是唯一数据源
 * - 所有写操作都等待服务端返回的快照，不做本地乐观更新，避免界面跳变
 * - 订阅者（视图）在快照变更时重新渲染
 * - 最近一次快照缓存到 localStorage，服务器暂时不可达时可离线打开 UI（只读展示）
 */

import { storageGet, storageSet } from './util.js';

const SNAPSHOT_CACHE_KEY = 'tm_snapshot_cache';
let persistTimer = null;

export const store = {
  /** @type {{state: object, runtime: object} | null} */
  snapshot: null,
  /** 快照来源：initial / mutation / presence / tick / playing / reconnect */
  reason: 'initial',
  /** 服务端时间 - 本地时间 的偏移（毫秒），用于倒计时/时钟校准 */
  offsetMs: 0,
  /** SSE 连接状态：connecting | online | offline */
  sseStatus: 'connecting',
  /** 最近一次收到服务端时间（毫秒） */
  syncedAt: 0,
  auth: { pinEnabled: false, hasToken: false },
  /** 服务端健康信息（/api/health） */
  health: null,
  /** 页面间共享的临时 UI 状态（不持久化） */
  ui: {},
  listeners: new Set(),
};

/** 获取服务端 state 快照 */
export function getState() {
  return store.snapshot ? store.snapshot.state : null;
}

/** 获取服务端 runtime（实时计算，不落盘） */
export function getRuntime() {
  return store.snapshot ? store.snapshot.runtime || {} : {};
}

/** 当前服务端时间（毫秒），基于偏移校准 */
export function serverNow() {
  return Date.now() + store.offsetMs;
}

/** 应用服务端快照并通知所有视图 */
export function applySnapshot(payload, reason = 'mutation') {
  if (!payload || typeof payload !== 'object' || !payload.state) return false;
  const runtime = payload.runtime && typeof payload.runtime === 'object' ? payload.runtime : {};
  store.snapshot = { state: payload.state, runtime };
  store.reason = reason;
  store.syncedAt = Date.now();
  // runtime.nowMs 由服务端下发时用于校准本地时钟
  let nowMs = runtime.nowMs;
  if (typeof nowMs === 'string') nowMs = Date.parse(nowMs);
  if (typeof nowMs === 'number' && Number.isFinite(nowMs)) {
    store.offsetMs = nowMs - Date.now();
  }
  emit();
  persistSnapshotThrottled();
  return true;
}

/** 缓存快照（裁剪日志，节流写入，避免频繁序列化） */
function persistSnapshotThrottled() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const snapshot = store.snapshot;
      if (!snapshot) return;
      const state = { ...snapshot.state, logs: (snapshot.state.logs || []).slice(0, 80) };
      storageSet(SNAPSHOT_CACHE_KEY, JSON.stringify({
        state,
        runtime: snapshot.runtime,
        savedAt: Date.now(),
      }));
    } catch {
      /* 缓存失败不影响主流程（例如隐私模式容量不足） */
    }
  }, 1200);
}

/** 读取离线快照；没有则返回 null */
export function loadCachedSnapshot() {
  const raw = storageGet(SNAPSHOT_CACHE_KEY, '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.state && typeof parsed.state === 'object') {
      return { state: parsed.state, runtime: parsed.runtime || {}, savedAt: parsed.savedAt || 0 };
    }
  } catch {
    /* 损坏的缓存直接忽略 */
  }
  return null;
}

export function setSSEStatus(status) {
  if (store.sseStatus === status) return;
  store.sseStatus = status;
  emit();
}

export function setAuth(pinEnabled, hasToken = false) {
  store.auth = { pinEnabled: Boolean(pinEnabled), hasToken: Boolean(hasToken) };
}

export function setHealth(health) {
  store.health = health || null;
  emit();
}

/** 订阅状态变更，返回取消订阅函数 */
export function subscribe(listener) {
  store.listeners.add(listener);
  return () => store.listeners.delete(listener);
}

function emit() {
  for (const listener of [...store.listeners]) {
    try {
      listener(store.reason);
    } catch (error) {
      // 单个视图渲染失败不应影响其他逻辑
      console.error('[TimeMane] 视图渲染异常', error);
    }
  }
}
