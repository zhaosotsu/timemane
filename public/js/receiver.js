/**
 * 电脑接收端核心逻辑（喊话自动出声 + 摄像头直播自动全屏播放）
 *
 * 由「接收端」页面（player.html / player-page.js）使用：
 * - 自动连接两条通道：role=play（喊话 PCM 音频）与 role=view（摄像头 WebM 视频）
 * - 自动开声：浏览器允许时静默启动；被自动播放策略拦截时提示「点一下开启」
 * - 直播画面：MediaSource + WebM 分片；直播开始自动铺满窗口（尽力尝试浏览器全屏）
 * - 通过 {type:'audio-state'} 把「声音是否已开」上报服务端，中控台可据此提醒
 *
 * 说明：本文件不依赖样式表，直播覆盖层的样式全部内联，避免污染中控台样式。
 */

import { TalkSocket, createPlayer } from './talk-client.js';
import { getClientId } from './presence.js';

const VOLUME_KEY = 'timemane-receiver-volume';
const LEGACY_VOLUME_KEY = 'timemane-talk-volume';
const MAX_LIVE_QUEUE = 24;
const MAX_LIVE_BYTES = 12 * 1024 * 1024;

function clampVolume(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 100;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function readStoredVolume() {
  try {
    const raw = localStorage.getItem(VOLUME_KEY) ?? localStorage.getItem(LEGACY_VOLUME_KEY);
    return raw === null || raw === '' ? 100 : clampVolume(raw);
  } catch {
    return 100;
  }
}

function base64ToBytes(text) {
  const binary = atob(String(text || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * @param {{
 *   name?: string,
 *   clientId?: string,
 *   mount?: HTMLElement,
 *   autoStart?: boolean,
 *   volume?: number,
 *   onStatus?: (status: object) => void,
 *   onState?: (state: object) => void,
 *   onLevel?: (level: number) => void,
 *   onLive?: (live: object|null) => void,
 *   onError?: (message: string) => void,
 * }} [options]
 */
export function createReceiver(options = {}) {
  const {
    name = '电脑接收端',
    clientId = getClientId(),
    mount = document.body,
    autoStart = true,
    volume: initialVolume = readStoredVolume(),
    onStatus = null,
    onState = null,
    onLevel = null,
    onLive = null,
    onError = null,
  } = options;

  const player = createPlayer({ onLevel });
  let playSocket = null;
  let viewSocket = null;
  let playConnected = false;
  let viewConnected = false;
  let audioReady = false;
  let audioAttempt = null;
  let audioRetryTimer = null;
  let unlockBound = false;
  let lastStatus = null;
  let live = null;
  let volume = clampVolume(initialVolume);
  let destroyed = false;
  let talkFrames = 0;
  const debugLog = [];

  player.setVolume(volume / 100);

  /* ------------------------------------------------------------ 状态快照 */

  function stateSnapshot() {
    return {
      audioReady,
      playConnected,
      viewConnected,
      volume,
      talkFrames,
      listeners: lastStatus?.listeners ?? 0,
      listenersReady: lastStatus?.listenersReady ?? 0,
      viewers: lastStatus?.viewers ?? 0,
      talker: lastStatus?.talker ?? null,
      live: lastStatus?.live ?? null,
      livePlaying: Boolean(live),
      cameraOnline: Boolean(lastStatus?.cameraOnline),
    };
  }

  function emitState() {
    if (destroyed) return;
    try {
      onState?.(stateSnapshot());
    } catch {
      /* 忽略页面回调异常 */
    }
  }

  function reportError(message) {
    if (!message || destroyed) return;
    try {
      onError?.(String(message));
    } catch {
      /* 忽略 */
    }
  }

  /* ---------------------------------------------------------------- 连接 */

  function syncAudioState() {
    if (playSocket && playSocket.connected) {
      playSocket.send({ type: 'audio-state', ready: audioReady });
    }
  }

  function connectSockets() {
    if (destroyed) return;
    if (!playSocket) {
      playSocket = new TalkSocket({
        role: 'play',
        name,
        clientId,
        onOpen: () => {
          playConnected = true;
          syncAudioState();
          emitState();
        },
        onClose: () => {
          playConnected = false;
          emitState();
        },
        onStatus: handleStatus,
        onAudio: (buffer) => {
          talkFrames += 1;
          player.push(buffer);
        },
        onError: (message) => reportError(message),
      });
      playSocket.connect();
    }
    if (!viewSocket) {
      viewSocket = new TalkSocket({
        role: 'view',
        name,
        clientId,
        onOpen: () => {
          viewConnected = true;
          emitState();
        },
        onClose: () => {
          viewConnected = false;
          emitState();
        },
        onStatus: handleStatus,
        onMessage: (message) => {
          if (message?.type === 'live-init') handleLiveInit(message);
        },
        onAudio: (buffer) => handleLiveChunk(buffer),
        onError: (message) => reportError(message),
      });
      viewSocket.connect();
    }
  }

  /* ------------------------------------------------------------ 声音解锁 */

  /** 尝试开声（用户手势或浏览器允许时）。返回是否真的能出声。 */
  async function unlockAudio() {
    if (destroyed) return false;
    let ready = false;
    try {
      ready = await player.start();
    } catch {
      ready = false;
    }
    audioReady = Boolean(ready);
    syncAudioState();
    if (audioReady) stopAudioRetry();
    emitState();
    return audioReady;
  }

  /** 合并并发调用：同一时间只做一次开声尝试 */
  function ensureAudio() {
    if (destroyed) return Promise.resolve(false);
    if (audioReady) return Promise.resolve(true);
    if (audioAttempt) return audioAttempt;
    audioAttempt = unlockAudio().finally(() => {
      audioAttempt = null;
    });
    return audioAttempt;
  }

  function bindUnlock() {
    if (unlockBound || destroyed) return;
    unlockBound = true;
    const handler = () => {
      if (audioReady) {
        removeUnlock();
        return;
      }
      ensureAudio().then((ready) => {
        if (ready) removeUnlock();
      });
      // 直播画面被自动播放策略挡住时，任何一次点击也顺手恢复画面
      if (live && live.video.paused) {
        live.video.play().then(() => hideTap(live)).catch(() => {});
      }
    };
    const removeUnlock = () => {
      unlockBound = false;
      document.removeEventListener('pointerdown', handler, true);
      document.removeEventListener('keydown', handler, true);
      document.removeEventListener('touchstart', handler, true);
    };
    document.addEventListener('pointerdown', handler, true);
    document.addEventListener('keydown', handler, true);
    document.addEventListener('touchstart', handler, true);
  }

  function startAudioRetry() {
    if (audioRetryTimer || audioReady || destroyed) return;
    audioRetryTimer = setInterval(() => {
      if (audioReady || destroyed) {
        stopAudioRetry();
        return;
      }
      ensureAudio();
    }, 2000);
  }

  function stopAudioRetry() {
    if (audioRetryTimer) {
      clearInterval(audioRetryTimer);
      audioRetryTimer = null;
    }
  }

  /* ---------------------------------------------------------- 喊话与直播状态 */

  function handleStatus(status) {
    if (!status || typeof status !== 'object' || destroyed) return;
    lastStatus = status;
    // 直播管线跟随服务端 presence：开始、切换（since 变化）、结束
    if (status.live) {
      if (!live || live.since !== status.live.since || live.mime !== status.live.mime) {
        if (live) teardownLive();
        startLive(status.live);
      }
    } else if (live) {
      teardownLive();
    }
    if (status.talker?.speaking && !audioReady) {
      ensureAudio();
      startAudioRetry();
    }
    try {
      onStatus?.(status);
    } catch {
      /* 忽略 */
    }
    emitState();
  }

  /* ------------------------------------------------------------ 直播画面 */

  function startLive(info) {
    if (destroyed) return;
    if (typeof MediaSource === 'undefined') {
      reportError('当前浏览器不支持直播画面（缺少 MediaSource），请用 Chrome / Edge 打开接收端');
      return;
    }
    const mime = String(info.mime || 'video/webm;codecs=vp8,opus');

    const overlay = document.createElement('div');
    overlay.setAttribute('data-testid', 'tm-live-overlay');
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483000', 'background:#000',
      'display:flex', 'align-items:center', 'justify-content:center', 'overflow:hidden',
    ].join(';');

    const video = document.createElement('video');
    video.playsInline = true;
    video.autoplay = true;
    video.muted = false;
    video.setAttribute('playsinline', '');
    video.setAttribute('autoplay', '');
    video.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#000;display:block';

    const bar = document.createElement('div');
    bar.style.cssText = [
      'position:absolute', 'top:0', 'left:0', 'right:0', 'display:flex', 'align-items:center', 'gap:10px',
      'padding:12px 16px', 'background:linear-gradient(180deg,rgba(0,0,0,.66),rgba(0,0,0,0))',
      'color:#fff', 'font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif',
      'pointer-events:none',
    ].join(';');
    const dot = document.createElement('span');
    dot.style.cssText = 'width:9px;height:9px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.3);flex:none';
    const label = document.createElement('span');
    label.textContent = `摄像头直播 · ${info.name || '手机'}`;
    label.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    const button = (text, onClick) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.textContent = text;
      el.style.cssText = [
        'pointer-events:auto', 'border:1px solid rgba(255,255,255,.28)', 'background:rgba(255,255,255,.12)',
        'color:#fff', 'border-radius:9px', 'padding:6px 12px', 'font:12px/1.2 inherit', 'cursor:pointer',
      ].join(';');
      el.addEventListener('click', (event) => {
        event.stopPropagation();
        onClick?.();
      });
      return el;
    };
    const fullscreenBtn = button('全屏', () => requestFullscreen());
    const collapseBtn = button('收起画面', () => collapseLive());
    bar.append(dot, label, fullscreenBtn, collapseBtn);

    const tap = document.createElement('button');
    tap.type = 'button';
    tap.textContent = '点击播放直播';
    tap.style.cssText = [
      'position:absolute', 'left:50%', 'top:50%', 'transform:translate(-50%,-50%)',
      'pointer-events:auto', 'border:1px solid rgba(255,255,255,.3)', 'background:rgba(0,0,0,.42)',
      'color:#fff', 'border-radius:999px', 'padding:14px 26px', 'font:15px/1.2 inherit', 'cursor:pointer',
    ].join(';');
    tap.hidden = true;
    tap.addEventListener('click', async (event) => {
      event.stopPropagation();
      await ensureAudio();
      if (live) {
        live.video.play().then(() => hideTap(live)).catch(() => {});
      }
    });

    overlay.append(video, bar, tap);
    mount.appendChild(overlay);

    const mediaSource = new MediaSource();
    const objectUrl = URL.createObjectURL(mediaSource);
    video.src = objectUrl;
    debugLog.push(`create ${mime}`);

    const session = {
      since: info.since,
      mime,
      name: info.name || '',
      video,
      overlay,
      bar,
      tap,
      pill: null,
      mediaSource,
      objectUrl,
      sourceBuffer: null,
      queue: [],
      frames: 0,
      bytes: 0,
      played: false,
      collapsed: false,
      fullscreenRequested: false,
    };
    live = session;

    mediaSource.addEventListener('sourceopen', () => {
      if (destroyed || live !== session) return;
      try {
        const buffer = mediaSource.addSourceBuffer(mime);
        debugLog.push(`sourceopen sb ${mime}`);
        buffer.addEventListener('updateend', () => {
          if (live !== session) return;
          adjustPlayback(session);
          pumpLive();
        });
        buffer.addEventListener('error', () => failLive(session, '直播画面解码失败'));
        session.sourceBuffer = buffer;
        pumpLive();
      } catch (error) {
        debugLog.push(`sb error ${error?.name || error}`);
        failLive(session, `当前浏览器无法播放该直播编码（${mime}）`);
      }
    });

    // 自动播放策略：允许时直接播；被拦截时显示「点击播放直播」
    video.play().then(() => hideTap(session)).catch(() => {
      if (session.frames > 0) showTap(session);
    });

    // 页面内全屏：被自动播放/全屏策略拒绝时静默失败（脚本启动的接收端窗口本身是全屏的）
    requestFullscreen();
    try {
      onLive?.({ since: info.since, name: info.name, mime });
    } catch {
      /* 忽略 */
    }
    emitState();
  }

  function handleLiveInit(message) {
    if (!live) {
      if (lastStatus?.live) startLive(lastStatus.live);
      if (!live) return;
    }
    try {
      const bytes = base64ToBytes(message.data);
      if (!bytes.length) return;
      live.queue.unshift(bytes);
      pumpLive();
    } catch {
      /* 忽略非法初始化段 */
    }
  }

  function handleLiveChunk(buffer) {
    if (!live || !buffer) return;
    live.frames += 1;
    live.bytes += buffer.byteLength || 0;
    if (live.queue.length >= MAX_LIVE_QUEUE) live.queue.shift();
    live.queue.push(new Uint8Array(buffer));
    pumpLive();
  }

  function pumpLive() {
    const session = live;
    if (!session || !session.sourceBuffer || session.sourceBuffer.updating || !session.queue.length) return;
    if (session.mediaSource.readyState !== 'open') return;
    const chunk = session.queue.shift();
    try {
      session.sourceBuffer.appendBuffer(chunk);
    } catch (error) {
      if (error?.name === 'QuotaExceededError') {
        trimLive(session);
        session.queue.unshift(chunk);
        setTimeout(() => {
          if (live === session) pumpLive();
        }, 150);
      } else {
        failLive(session, `直播画面缓冲失败：${error?.message || error}`);
      }
    }
  }

  function adjustPlayback(session) {
    const video = session.video;
    try {
      const buffered = video.buffered;
      if (buffered.length) {
        const end = buffered.end(buffered.length - 1);
        if (!session.played && end > 0.15) {
          video.currentTime = Math.max(buffered.start(0), end - 0.25);
          session.played = true;
        } else if (session.played && end - video.currentTime > 2.2) {
          // 落后太多就跳到直播边缘，保持「实时」
          video.currentTime = Math.max(buffered.start(0), end - 0.7);
        }
      }
      if (video.paused && session.frames > 0) {
        video.play().then(() => hideTap(session)).catch(() => showTap(session));
      }
    } catch {
      /* 忽略 */
    }
    if (session.bytes > MAX_LIVE_BYTES) trimLive(session);
  }

  function trimLive(session) {
    try {
      if (!session.sourceBuffer || session.sourceBuffer.updating) return;
      const buffered = session.video.buffered;
      if (!buffered.length) return;
      const start = buffered.start(0);
      const keepFrom = Math.max(start + 0.5, session.video.currentTime - 4);
      if (keepFrom - start > 2) session.sourceBuffer.remove(start, keepFrom);
    } catch {
      /* 忽略 */
    }
  }

  function showTap(session) {
    if (!session || live !== session) return;
    session.tap.hidden = false;
  }

  function hideTap(session) {
    if (!session) return;
    session.tap.hidden = true;
  }

  function failLive(session, message) {
    reportError(message);
    if (live === session) teardownLive();
  }

  function collapseLive() {
    const session = live;
    if (!session) return;
    session.collapsed = true;
    session.overlay.style.display = 'none';
    if (!session.pill) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.textContent = '摄像头直播中 · 恢复画面';
      pill.setAttribute('data-testid', 'tm-live-pill');
      pill.style.cssText = [
        'position:fixed', 'right:18px', 'bottom:18px', 'z-index:2147483000',
        'border:1px solid rgba(239,68,68,.55)', 'background:rgba(15,23,42,.92)', 'color:#fff',
        'border-radius:999px', 'padding:10px 18px', 'font:13px/1.2 system-ui,sans-serif', 'cursor:pointer',
        'box-shadow:0 8px 24px rgba(0,0,0,.35)',
      ].join(';');
      pill.addEventListener('click', () => {
        session.overlay.style.display = 'flex';
        pill.remove();
        session.pill = null;
        session.collapsed = false;
        requestFullscreen();
      });
      document.body.appendChild(pill);
      session.pill = pill;
    }
  }

  async function requestFullscreen() {
    if (typeof document === 'undefined' || !document.documentElement?.requestFullscreen) return false;
    if (document.fullscreenElement) return true;
    try {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      if (live) live.fullscreenRequested = true;
      return true;
    } catch {
      // 没有用户手势时浏览器会拒绝：接收端脚本启动的全屏窗口不需要这一步
      return false;
    }
  }

  function teardownLive() {
    const session = live;
    if (!session) return;
    live = null;
    try {
      if (session.mediaSource && session.mediaSource.readyState === 'open') session.mediaSource.endOfStream();
    } catch {
      /* 忽略 */
    }
    try {
      session.video.pause();
      session.video.removeAttribute('src');
      session.video.load?.();
    } catch {
      /* 忽略 */
    }
    try {
      URL.revokeObjectURL(session.objectUrl);
    } catch {
      /* 忽略 */
    }
    try {
      session.overlay.remove();
    } catch {
      /* 忽略 */
    }
    try {
      session.pill?.remove();
    } catch {
      /* 忽略 */
    }
    if (session.fullscreenRequested && document.fullscreenElement) {
      try {
        document.exitFullscreen?.().catch?.(() => {});
      } catch {
        /* 忽略 */
      }
    }
    try {
      onLive?.(null);
    } catch {
      /* 忽略 */
    }
    emitState();
  }

  /* -------------------------------------------------------------- 音量等 */

  function setVolume(value) {
    volume = clampVolume(value);
    player.setVolume(volume / 100);
    if (live) {
      try {
        live.video.volume = volume / 100;
      } catch {
        /* 忽略 */
      }
    }
    try {
      localStorage.setItem(VOLUME_KEY, String(volume));
    } catch {
      /* 忽略存储异常 */
    }
    emitState();
  }

  /* ------------------------------------------------------------ 对外接口 */

  function debug() {
    return {
      ...stateSnapshot(),
      debug: {
        audio: player.debug,
        live: live
          ? {
            since: live.since,
            mime: live.mime,
            frames: live.frames,
            bytes: live.bytes,
            queue: live.queue.length,
            readyState: live.video.readyState,
            paused: live.video.paused,
            currentTime: live.video.currentTime,
            buffered: (() => {
              try {
                const ranges = live.video.buffered;
                return ranges.length ? [ranges.start(ranges.length - 1), ranges.end(ranges.length - 1)] : null;
              } catch {
                return null;
              }
            })(),
            collapsed: live.collapsed,
            msState: (() => {
              try {
                return live.mediaSource.readyState;
              } catch {
                return 'unknown';
              }
            })(),
            hasSourceBuffer: Boolean(live.sourceBuffer),
            sourceBufferUpdating: Boolean(live.sourceBuffer?.updating),
            videoError: live.video.error ? (live.video.error.message || live.video.error.code) : null,
            log: debugLog.slice(-12),
          }
          : null,
      },
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopAudioRetry();
    teardownLive();
    try {
      player.stop();
    } catch {
      /* 忽略 */
    }
    try {
      playSocket?.close();
      viewSocket?.close();
    } catch {
      /* 忽略 */
    }
    playSocket = null;
    viewSocket = null;
  }

  // 页面重新可见时再尝试一次开声（部分浏览器在后台会挂起 AudioContext）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !audioReady && autoStart) ensureAudio();
  });

  connectSockets();
  if (autoStart) {
    ensureAudio();
    bindUnlock();
  } else {
    emitState();
  }

  return {
    start() {
      connectSockets();
      bindUnlock();
      return ensureAudio();
    },
    unlock: ensureAudio,
    setVolume,
    getVolume() {
      return volume;
    },
    requestFullscreen,
    collapseLive,
    debug,
    state: stateSnapshot,
    destroy,
    get audioReady() {
      return audioReady;
    },
  };
}
