/**
 * 实时喊话 / 摄像头直播中继（hub）
 *
 * 数据流（WebSocket 二进制帧，均在内存里转发，不落盘）：
 *   手机麦克风（role=talk）→ 服务器 → 电脑接收端（role=play）  16kHz/16bit 单声道 PCM，30ms 一帧
 *   手机摄像头（role=camera）→ 服务器 → 电脑接收端（role=view） WebM 分片（MediaRecorder，300ms 一片）
 *
 * 约定：
 * - 同一时间只允许一台设备说话、一台设备直播；同一 clientId 重连会替换旧连接。
 * - talk 的二进制只发给 play，camera 的二进制只发给 view。
 * - camera 必须收到 {type:'start', mime} 后才开始转发；服务端会缓存第一片 WebM 初始化段，
 *   供直播中途才连上的接收端补发（{type:'live-init'}），否则它无法解码。
 * - 接音箱的电脑接收端在 127.0.0.1 上连接 play/view 时由 server.js 放行（无需 PIN）。
 */

const ROLES = new Set(['talk', 'play', 'camera', 'view']);
const LIVE_INIT_MAX_BYTES = 512 * 1024;
const DEFAULT_MIME = 'video/webm;codecs=vp8,opus';

/** 只接受 WebM 类 mime，避免把任意字符串发给播放端 */
function normalizeMime(value) {
  const mime = String(value || '').trim().slice(0, 120);
  if (!mime) return DEFAULT_MIME;
  if (!/^video\/webm(?:;codecs=[a-z0-9.,_-]+)?$/i.test(mime)) return DEFAULT_MIME;
  return mime;
}

/**
 * @param {{
 *   onEvent?: (type:'talk-start'|'talk-stop'|'talk-join'|'talk-leave'|'live-start'|'live-stop', info:{name:string, listeners:number, viewers:number}) => void,
 *   logger?: { warn: Function },
 * }} [options]
 */
export function createTalkHub({ onEvent = null, logger = null } = {}) {
  /** @type {Set<{conn:object, role:'talk'|'play'|'camera'|'view', name:string, clientId:string, speaking:boolean, audioReady:boolean, joinedAt:number, live:{since:number, mime:string, init:Buffer|null}|null}>} */
  const clients = new Set();
  const stats = {
    framesIn: 0,
    bytesIn: 0,
    framesOut: 0,
    talkStartedAt: 0,
    talkTotalMs: 0,
    liveFramesIn: 0,
    liveBytesIn: 0,
    liveStartedAt: 0,
    liveTotalMs: 0,
  };

  function countRole(role, predicate = null) {
    let count = 0;
    for (const client of clients) {
      if (client.role !== role) continue;
      if (predicate && !predicate(client)) continue;
      count += 1;
    }
    return count;
  }

  function roleClientOf(role) {
    for (const client of clients) if (client.role === role) return client;
    return null;
  }

  const talkerOf = () => roleClientOf('talk');
  const cameraOf = () => roleClientOf('camera');

  function emitEvent(type, client) {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(type, {
        name: client.name,
        listeners: countRole('play'),
        viewers: countRole('view'),
      });
    } catch (error) {
      logger?.warn?.('[TimeMane] 喊话事件回调失败：', error?.message || error);
    }
  }

  /** 当前喊话/直播状态（供 /api/talk/status 与前端展示） */
  function status() {
    const talker = talkerOf();
    const camera = cameraOf();
    const live = camera && camera.live
      ? { name: camera.name, clientId: camera.clientId, since: camera.live.since, mime: camera.live.mime }
      : null;
    return {
      talker: talker
        ? { name: talker.name, clientId: talker.clientId, speaking: talker.speaking, since: talker.joinedAt }
        : null,
      live,
      cameraOnline: Boolean(camera),
      listeners: countRole('play'),
      listenersReady: countRole('play', (client) => client.audioReady),
      viewers: countRole('view'),
      stats: {
        framesIn: stats.framesIn,
        bytesIn: stats.bytesIn,
        framesOut: stats.framesOut,
        talkTotalMs: stats.talkTotalMs + (stats.talkStartedAt ? Date.now() - stats.talkStartedAt : 0),
        liveFramesIn: stats.liveFramesIn,
        liveBytesIn: stats.liveBytesIn,
        liveTotalMs: stats.liveTotalMs + (stats.liveStartedAt ? Date.now() - stats.liveStartedAt : 0),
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

  /** 清掉说话/直播的计时与状态（不广播、不一定发事件） */
  function releaseSession(client, { emit = true } = {}) {
    if (client.role === 'talk' && client.speaking) {
      client.speaking = false;
      if (stats.talkStartedAt) {
        stats.talkTotalMs += Date.now() - stats.talkStartedAt;
        stats.talkStartedAt = 0;
      }
      if (emit) emitEvent('talk-leave', client);
    }
    if (client.role === 'camera' && client.live) {
      if (stats.liveStartedAt) {
        stats.liveTotalMs += Date.now() - stats.liveStartedAt;
        stats.liveStartedAt = 0;
      }
      client.live = null;
      if (emit) emitEvent('live-stop', client);
    }
  }

  function startLive(client, message) {
    client.live = { since: Date.now(), mime: normalizeMime(message.mime), init: null };
    stats.liveStartedAt = Date.now();
    broadcastPresence();
    emitEvent('live-start', client);
  }

  function stopLive(client) {
    if (!client.live) return;
    client.live = null;
    if (stats.liveStartedAt) {
      stats.liveTotalMs += Date.now() - stats.liveStartedAt;
      stats.liveStartedAt = 0;
    }
    broadcastPresence();
    emitEvent('live-stop', client);
  }

  /**
   * 接管一条 WebSocket 连接
   * @param {object} conn WsConnection
   * @param {{role?:string, name?:string, clientId?:string}} options
   * @returns {object|null} 被拒绝时返回 null（连接会关闭）
   */
  function attach(conn, { role = 'talk', name = '', clientId = '' } = {}) {
    const normalizedRole = ROLES.has(role) ? role : 'talk';
    const fallbackName = normalizedRole === 'talk'
      ? '手机麦克风'
      : normalizedRole === 'camera'
        ? '手机摄像头'
        : '电脑接收端';
    const normalizedName = String(name || '').trim().slice(0, 20) || fallbackName;
    const normalizedClientId = String(clientId || '').trim().slice(0, 64);

    if (normalizedRole === 'talk' || normalizedRole === 'camera') {
      const busyCode = normalizedRole === 'talk' ? 'TALKER_BUSY' : 'LIVE_BUSY';
      const busyMessage = normalizedRole === 'talk'
        ? '已有其他设备在说话，请稍后再试'
        : '另一台设备正在直播，请稍后再试';
      for (const existing of [...clients]) {
        if (existing.role !== normalizedRole) continue;
        const sameDevice = normalizedClientId && existing.clientId === normalizedClientId;
        if (sameDevice) {
          // 同一台手机刷新/重连：静默替换旧连接（稍后统一广播新的 presence）
          clients.delete(existing);
          releaseSession(existing, { emit: false });
          try {
            existing.conn.terminate();
          } catch {
            /* 忽略 */
          }
          continue;
        }
        // 已有别的设备在占用：拒绝，避免多人声音/画面叠加
        send(conn, { type: 'error', code: busyCode, message: busyMessage });
        conn.close(4001, normalizedRole === 'talk' ? 'talker busy' : 'camera busy');
        return null;
      }
    }

    const client = {
      conn,
      role: normalizedRole,
      name: normalizedName,
      clientId: normalizedClientId,
      speaking: false,
      audioReady: false,
      joinedAt: Date.now(),
      live: null,
    };
    clients.add(client);

    conn.on('binary', (buffer) => {
      if (!buffer || !buffer.length) return;
      if (client.role === 'talk') {
        stats.framesIn += 1;
        stats.bytesIn += buffer.length;
        for (const other of clients) {
          if (other.role === 'play' && other.conn.sendBinary(buffer)) stats.framesOut += 1;
        }
        return;
      }
      if (client.role === 'camera' && client.live) {
        stats.liveFramesIn += 1;
        stats.liveBytesIn += buffer.length;
        // 第一片通常带 WebM 初始化段：缓存下来，给直播中途加入的接收端补发
        if (!client.live.init && buffer.length <= LIVE_INIT_MAX_BYTES) {
          client.live.init = Buffer.from(buffer);
        }
        for (const other of clients) {
          if (other.role === 'view' && other.conn.sendBinary(buffer)) stats.framesOut += 1;
        }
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
        } else if (client.role === 'camera' && !client.live) {
          startLive(client, message);
        }
        return;
      }
      if (message.type === 'stop') {
        if (client.role === 'talk' && client.speaking) {
          client.speaking = false;
          if (stats.talkStartedAt) {
            stats.talkTotalMs += Date.now() - stats.talkStartedAt;
            stats.talkStartedAt = 0;
          }
          broadcastPresence();
          emitEvent('talk-stop', client);
        } else if (client.role === 'camera') {
          stopLive(client);
        }
        return;
      }
      if (message.type === 'audio-state') {
        if (client.role !== 'play') return;
        const ready = Boolean(message.ready);
        if (client.audioReady === ready) return;
        client.audioReady = ready;
        broadcastPresence();
        return;
      }
      if (message.type === 'name') {
        const next = String(message.name || '').trim().slice(0, 20);
        if (next) {
          client.name = next;
          broadcastPresence();
        }
        return;
      }
      if (message.type === 'ping') {
        send(conn, { type: 'pong', at: Date.now() });
      }
    });

    conn.on('close', () => {
      if (!clients.delete(client)) return;
      releaseSession(client);
      broadcastPresence();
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
    // 直播进行中、接收端才连上：补发初始化段（否则视频黑屏）
    if (client.role === 'view') {
      const camera = cameraOf();
      if (camera?.live?.init) {
        send(conn, { type: 'live-init', mime: camera.live.mime, data: camera.live.init.toString('base64') });
      }
    }
    if (client.role === 'talk') emitEvent('talk-join', client);
    broadcastPresence();
    return client;
  }

  /** 关闭全部喊话/直播连接（服务退出时调用） */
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
