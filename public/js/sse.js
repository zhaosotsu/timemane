/**
 * SSE 实时事件（契约 §8）
 * hello / state / ping；断线自动重连（EventSource 内置 + 手动兜底）。
 */

import { api, eventsUrl } from './api.js';
import { applySnapshot, setSSEStatus } from './store.js';

/**
 * 建立 SSE 连接
 * @param {{clientId:string, onHello?:Function, onOpen?:Function, onError?:Function}} options
 * @returns {{close:Function, reconnect:Function}}
 */
export function connectEvents({ clientId, onHello = null, onOpen = null, onError = null } = {}) {
  let source = null;
  let retryTimer = null;
  let attempts = 0;
  let closedByUs = false;
  let currentClientId = clientId;
  let authChecking = false;

  /** 连续失败后主动拉一次快照：若 token 已失效会触发 401 → 登录页 */
  async function checkAuth() {
    if (authChecking) return;
    authChecking = true;
    try {
      await api.state();
    } catch {
      // 401 已由 api 层统一处理；网络错误不打扰用户
    } finally {
      authChecking = false;
    }
  }

  function clearRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry() {
    clearRetry();
    if (closedByUs) return;
    attempts += 1;
    const delay = Math.min(1000 * attempts, 15000);
    retryTimer = setTimeout(() => {
      if (!closedByUs) open();
    }, delay);
  }

  function open() {
    closeSource();
    if (closedByUs) return;
    setSSEStatus('connecting');
    try {
      source = new EventSource(eventsUrl(currentClientId));
    } catch {
      setSSEStatus('offline');
      scheduleRetry();
      return;
    }

    source.addEventListener('open', () => {
      attempts = 0;
      setSSEStatus('online');
      if (typeof onOpen === 'function') onOpen();
    });

    source.addEventListener('hello', (event) => {
      attempts = 0;
      setSSEStatus('online');
      let data = null;
      try {
        data = JSON.parse(event.data);
      } catch {
        data = null;
      }
      if (typeof onHello === 'function') onHello(data);
    });

    source.addEventListener('state', (event) => {
      let data = null;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      applySnapshot(data, data && data.reason ? data.reason : 'mutation');
    });

    source.addEventListener('ping', () => {
      // 保活事件：确认连接健康
      setSSEStatus('online');
    });

    source.addEventListener('error', () => {
      if (closedByUs) return;
      setSSEStatus('connecting');
      if (typeof onError === 'function') onError();
      if (source && source.readyState === EventSource.CLOSED) {
        setSSEStatus('offline');
        if (attempts + 1 >= 2) checkAuth();
        scheduleRetry();
      }
    });
  }

  function closeSource() {
    if (source) {
      try {
        source.close();
      } catch {
        /* 忽略 */
      }
      source = null;
    }
  }

  function close() {
    closedByUs = true;
    clearRetry();
    closeSource();
    setSSEStatus('offline');
  }

  function reconnect(newClientId) {
    closedByUs = false;
    attempts = 0;
    if (newClientId) currentClientId = newClientId;
    clearRetry();
    open();
  }

  // 页面回到前台 / 网络恢复时，如果连接已被关闭则立即重连
  function onVisible() {
    if (document.visibilityState === 'visible' && source && source.readyState === EventSource.CLOSED && !closedByUs) {
      reconnect();
    }
  }
  function onOnline() {
    if (!closedByUs) reconnect();
  }
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);

  open();

  return {
    close,
    reconnect,
    destroy() {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      close();
    },
  };
}
