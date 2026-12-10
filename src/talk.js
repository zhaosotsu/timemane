/**
 * 实时喊话中继（hub）
 * 数据流：手机麦克风（talk）→ 服务器 → 电脑播放端（play），浏览器之间走 WebSocket 二进制帧
 * - 同一时间只允许一台设备说话（同一 clientId 重连会替换旧连接）
 * - 只在服务端做转发与在线状态，不落盘音频
 */

/**
 * @param {{
 *   onEvent?: (type:'talk-start'|'talk-stop'|'talk-join'|'talk-leave', info:{name:string, listeners:number}) => void,
 *   logger?: { warn: Function },
 * }} [options]
 */
export function createTalkHub({ onEvent = null, logger = null } = {}) {
  /** @type {Set<{conn:object, role:'talk'|'play', name:string, clientId:string, speaking:boolean, joinedAt:number}>} */
  const clients = new Set();
  const stats = {
    framesIn: 0,
    bytesIn: 0,
    framesOut: 0,
    talkStartedAt: 0,
    talkTotalMs: 0,
  };

  function emitEvent(type, client) {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(type, { name: client.name, listeners: listenerCount() });
    } catch (error) {
      logger?.warn?.('[TimeMane] 喊话事件回调失败：', error?.message || error);
    }
  }

  function listenerCount() {
    let count = 0;
    for (const client of clients) if (client.role === 'play') count += 1;
    return count;
  }

  function talkerOf() {
    for (const client of clients) if (client.role === 'talk') return client;
    return null;
  }

  /** 当前喊话状态（供 /api/talk/status 与前端展示） */
  function status() {
    const talker = talkerOf();
    return {
      talker: talker
        ? { name: talker.name, clientId: talker.clientId, speaking: talker.speaking, since: talker.joinedAt }
        : null,
      listeners: listenerCount(),
      stats: {
        framesIn: stats.framesIn,
        bytesIn: stats.bytesIn,
        framesOut: stats.framesOut,
        talkTotalMs: stats.talkTotalMs + (stats.talkStartedAt ? Date.now() - stats.talkStartedAt : 0),
      },
      updatedAt: new Date().toISOString(),
    };
  }

  function send(conn, payload) {
    try {
      conn.sendJson(payload);
    } catch {
      /* 对端已断开 */
    }
  }

  function broadcastPresence() {
    const payload = { type: 'presence', status: status() };
    for (const client of clients) send(client.conn, payload);
  }

  /**
   * 接管一条 WebSocket 连接
   * @param {object} conn WsConnection
   * @param {{role?:string, name?:string, clientId?:string}} options
   * @returns {object|null} 被拒绝时返回 null（连接会关闭）
   */
  function attach(conn, { role = 'talk', name = '', clientId = '' } = {}) {
    const normalizedRole = role === 'play' ? 'play' : 'talk';
    const normalizedName = String(name || '').trim().slice(0, 20)
      || (normalizedRole === 'talk' ? '手机麦克风' : '电脑播放端');
    const normalizedClientId = String(clientId || '').trim().slice(0, 64);

    if (normalizedRole === 'talk') {
      for (const existing of [...clients]) {
        if (existing.role !== 'talk') continue;
        const sameDevice = normalizedClientId && existing.clientId === normalizedClientId;
        if (sameDevice) {
          // 同一台手机刷新/重连：替换旧连接
          clients.delete(existing);
          try {
            existing.conn.close(4002, 'replaced');
          } catch {
            /* 忽略 */
          }
          continue;
        }
        // 已有别的设备在说话：拒绝，避免多人声音叠加
        send(conn, { type: 'error', code: 'TALKER_BUSY', message: '已有其他设备在说话，请稍后再试' });
        conn.close(4001, 'talker busy');
        return null;
      }
    }

    const client = {
      conn,
      role: normalizedRole,
      name: normalizedName,
      clientId: normalizedClientId,
      speaking: false,
      joinedAt: Date.now(),
    };
    clients.add(client);

    conn.on('binary', (buffer) => {
      if (client.role !== 'talk') return;
      stats.framesIn += 1;
      stats.bytesIn += buffer.length;
      for (const other of clients) {
        if (other.role === 'play' && other.conn.sendBinary(buffer)) stats.framesOut += 1;
      }
    });

    conn.on('message', (text) => {
      let message = null;
      try {
        message = JSON.parse(String(text));
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      if (message.type === 'start') {
        if (client.role === 'talk' && !client.speaking) {
          client.speaking = true;
          stats.talkStartedAt = Date.now();
          broadcastPresence();
          emitEvent('talk-start', client);
        }
      } else if (message.type === 'stop') {
        if (client.role === 'talk' && client.speaking) {
          client.speaking = false;
          if (stats.talkStartedAt) {
            stats.talkTotalMs += Date.now() - stats.talkStartedAt;
            stats.talkStartedAt = 0;
          }
          broadcastPresence();
          emitEvent('talk-stop', client);
        }
      } else if (message.type === 'name') {
        const next = String(message.name || '').trim().slice(0, 20);
        if (next) {
          client.name = next;
          broadcastPresence();
        }
      } else if (message.type === 'ping') {
        send(conn, { type: 'pong', at: Date.now() });
      }
    });

    conn.on('close', () => {
      clients.delete(client);
      broadcastPresence();
      if (client.role === 'talk') emitEvent('talk-leave', client);
    });
    conn.on('error', () => {
      /* 连接级错误由连接自身处理 */
    });

    send(conn, {
      type: 'welcome',
      role: client.role,
      clientId: client.clientId,
      name: client.name,
      status: status(),
    });
    if (client.role === 'talk') emitEvent('talk-join', client);
    broadcastPresence();
    return client;
  }

  /** 关闭全部喊话连接（服务退出时调用） */
  function closeAll() {
    for (const client of [...clients]) {
      try {
        client.conn.terminate();
      } catch {
        /* 忽略 */
      }
    }
    clients.clear();
  }

  return { attach, status, closeAll };
}
