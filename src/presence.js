/**
 * 在线中控台设备（presence）
 * - 前端每 15s 心跳一次；服务端 60s 未收到心跳判定离线
 * - 新增/信息变化/过期移除时触发 onChange（用于广播 SSE state）
 */

const DEFAULT_TTL_MS = 60 * 1000;
const DEFAULT_SWEEP_MS = 15 * 1000;

/**
 * @param {{onChange?: (clients: object[]) => void, ttlMs?: number, sweepMs?: number}} [options]
 * @returns {{
 *   touch: (info: {clientId:string, platform?:string, name?:string, ip?:string, userAgent?:string}) => object[],
 *   remove: (clientId:string) => object[],
 *   list: () => object[],
 *   stop: () => void,
 *   count: () => number,
 * }}
 */
export function createPresence({ onChange = null, ttlMs = DEFAULT_TTL_MS, sweepMs = DEFAULT_SWEEP_MS } = {}) {
  /** @type {Map<string, object>} */
  const clients = new Map();
  let timer = null;

  function notify() {
    if (typeof onChange !== 'function') return;
    try {
      onChange(list());
    } catch {
      /* 广播失败不影响业务 */
    }
  }

  function ensureTimer() {
    if (timer) return;
    timer = setInterval(sweep, Math.max(1000, Number(sweepMs) || DEFAULT_SWEEP_MS));
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stopTimerIfEmpty() {
    if (clients.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function list() {
    return [...clients.values()]
      .map((c) => ({ ...c }))
      .sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0));
  }

  function touch({ clientId, platform = 'other', name = '', ip = '', userAgent = '' } = {}) {
    const id = typeof clientId === 'string' ? clientId.trim().slice(0, 64) : '';
    if (!id) return list();
    const previous = clients.get(id);
    const entry = {
      id,
      platform: String(platform || 'other').slice(0, 20),
      name: String(name || '').slice(0, 40),
      ip: String(ip || '').slice(0, 60),
      userAgent: String(userAgent || '').slice(0, 200),
      lastSeenAt: new Date().toISOString(),
    };
    clients.set(id, entry);
    ensureTimer();
    const changed =
      !previous ||
      previous.platform !== entry.platform ||
      previous.name !== entry.name ||
      previous.ip !== entry.ip;
    if (changed) notify();
    return list();
  }

  function remove(clientId) {
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    if (!id) return list();
    if (clients.delete(id)) {
      stopTimerIfEmpty();
      notify();
    }
    return list();
  }

  function sweep() {
    const now = Date.now();
    let changed = false;
    for (const [id, entry] of [...clients.entries()]) {
      const seen = Date.parse(entry.lastSeenAt);
      if (!Number.isFinite(seen) || now - seen > ttlMs) {
        clients.delete(id);
        changed = true;
      }
    }
    stopTimerIfEmpty();
    if (changed) notify();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    touch,
    remove,
    list,
    stop,
    count() {
      return clients.size;
    },
  };
}
