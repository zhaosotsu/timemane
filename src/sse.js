/**
 * SSE 广播中心（Server-Sent Events）
 * - 每个连接一个 res；15s 发送 ping 保活
 * - 写失败（客户端已断开）静默移除
 * - 契约 §8：event = hello / state / ping
 */

/**
 * @returns {{
 *   handle: (req:any, res:any, options?:{clientId?:string, hello?:object}) => object,
 *   broadcast: (event:string, data:any) => void,
 *   count: number,
 *   closeAll: () => void,
 *   clients: () => object[],
 * }}
 */
export function createSseHub({ pingMs = 15000 } = {}) {
  /** @type {Map<number, {id:number, clientId:string, res:any, createdAt:number, send:(e:string,d:any)=>boolean}>} */
  const connections = new Map();
  let seq = 0;
  let pingTimer = null;

  function frame(event, data) {
    const payload = typeof data === 'string' ? data : JSON.stringify(data ?? {});
    return `event: ${event}\ndata: ${payload}\n\n`;
  }

  function ensurePing() {
    if (pingTimer) return;
    pingTimer = setInterval(() => {
      const now = Date.now();
      for (const id of [...connections.keys()]) {
        const conn = connections.get(id);
        if (!conn) continue;
        if (!safeWrite(conn, frame('ping', { t: now }))) removeConnection(id);
      }
    }, Math.max(1000, Number(pingMs) || 15000));
    if (typeof pingTimer.unref === 'function') pingTimer.unref();
  }

  function stopPingIfEmpty() {
    if (connections.size === 0 && pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function safeWrite(conn, text) {
    try {
      if (!conn.res || conn.res.writableEnded || conn.res.destroyed) return false;
      conn.res.write(text);
      return true;
    } catch {
      return false;
    }
  }

  function removeConnection(id) {
    const conn = connections.get(id);
    if (!conn) return;
    connections.delete(id);
    try {
      conn.res.end();
    } catch {
      /* 已断开，忽略 */
    }
    stopPingIfEmpty();
  }

  function handle(req, res, { clientId = '', hello = null } = {}) {
    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform, no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      // 断线后浏览器 3s 重连
      res.write('retry: 3000\n\n');
    } catch {
      /* 写头失败：连接已关闭 */
    }

    const id = ++seq;
    const conn = {
      id,
      clientId: String(clientId || ''),
      res,
      createdAt: Date.now(),
      send(event, data) {
        return safeWrite(conn, frame(event, data));
      },
      close() {
        removeConnection(id);
      },
    };
    connections.set(id, conn);
    ensurePing();

    const cleanup = () => removeConnection(id);
    try {
      req.on('close', cleanup);
      req.on('error', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
    } catch {
      /* 忽略 */
    }

    if (hello) conn.send('hello', hello);
    return conn;
  }

  function broadcast(event, data) {
    const text = frame(event, data);
    for (const id of [...connections.keys()]) {
      const conn = connections.get(id);
      if (!conn) continue;
      if (!safeWrite(conn, text)) removeConnection(id);
    }
  }

  function closeAll() {
    for (const id of [...connections.keys()]) removeConnection(id);
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  return {
    handle,
    broadcast,
    get count() {
      return connections.size;
    },
    clients() {
      return [...connections.values()].map((c) => ({ id: c.id, clientId: c.clientId, createdAt: c.createdAt }));
    },
    closeAll,
  };
}
