/**
 * 手机摄像头直播发送端
 *
 * 流程：getUserMedia → TalkSocket(role=camera) → 等 open → 发 {type:'start'} → MediaRecorder.start(300)
 *      每 300ms 一片 WebM，按顺序 arrayBuffer() 后用 WS 二进制发给服务器，服务器转发给电脑接收端（role=view）。
 * 停止：recorder.stop() → 等最后分片发完 → 发 {type:'stop'} → 关闭 socket、停止所有 track。
 *
 * 独立页面（/camera.html），不依赖主应用 DOM；样式在 camera.html 内，类名统一 cam- 前缀。
 * 调试钩子：window.__tmCamera() / window.__tmCameraStart() / window.__tmCameraStop()
 */

import { TalkSocket } from './talk-client.js';
import { apiFetch } from './api.js';
import { getClientId } from './presence.js';
import { iconHTML } from './icons.js';

const RECORDER_SLICE_MS = 300;
const OPEN_TIMEOUT_MS = 8000;
const FLUSH_TIMEOUT_MS = 3000;
const POLL_INTERVAL_MS = 5000;
const DEFAULT_HTTPS_PORT = 8443;
const AUDIO_BITRATE = 48000;
// 直播中没有电脑接收端时：先提示，超过宽限期自动停止，避免手机白录、白耗流量
const NO_VIEWER_STOP_MS = 15000;
// 与服务器断开连接（自动重连不上）超过宽限期也自动停止
const DISCONNECT_STOP_MS = 15000;
// 旋转屏幕后重新采集的防抖时间
const ORIENTATION_DEBOUNCE_MS = 600;
const AUTH_MESSAGE = '还没有登录中控台。请先打开 /#/talk 用 PIN 登录一次，再回到本页开始直播。';
const MIME_CANDIDATES = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm'];
const QUALITY_ORDER = ['360p', '480p', '720p'];
const QUALITIES = {
  '360p': { label: '流畅', width: 640, height: 360, bitrate: 500_000 },
  '480p': { label: '标准', width: 854, height: 480, bitrate: 900_000 },
  '720p': { label: '高清', width: 1280, height: 720, bitrate: 1_500_000 },
};

/** 带用户可读文案的业务错误（区别于浏览器返回的 DOMException） */
class LiveError extends Error {
  constructor(message, { cancelled = false } = {}) {
    super(message);
    this.name = 'LiveError';
    this.cancelled = cancelled;
  }
}

/**
 * 现有 TalkSocket 构造函数只保留 talk/play 两种角色，这里补成协议要求的 role=camera。
 * （TalkSocket.url getter 读取实例的 role，因此构造后覆盖即可，无需改 talk-client.js）
 */
class CameraSocket extends TalkSocket {
  constructor(options = {}) {
    super(options);
    this.role = 'camera';
  }
}

const els = {
  connDot: document.getElementById('conn-dot'),
  connText: document.getElementById('conn-text'),
  secureBanner: document.getElementById('secure-banner'),
  secureUrl: document.getElementById('secure-url'),
  secureCopy: document.getElementById('secure-copy'),
  errBox: document.getElementById('err-box'),
  errText: document.getElementById('err-text'),
  loginLink: document.getElementById('login-link'),
  preview: document.getElementById('preview'),
  video: document.getElementById('video'),
  placeholder: document.getElementById('placeholder'),
  liveBadge: document.getElementById('live-badge'),
  viewersPill: document.getElementById('viewers-pill'),
  viewersText: document.getElementById('viewers-text'),
  clock: document.getElementById('clock'),
  statPill: document.getElementById('stat-pill'),
  statText: document.getElementById('stat-text'),
  viewerWarn: document.getElementById('viewer-warn'),
  busyHint: document.getElementById('busy-hint'),
  toggle: document.getElementById('toggle-btn'),
  flipBtn: document.getElementById('flip-btn'),
  flipLabel: document.getElementById('flip-label'),
  audioSwitch: document.getElementById('audio-switch'),
  audioToggle: document.getElementById('audio-toggle'),
  ctlNote: document.getElementById('ctl-note'),
  qualityButtons: Array.from(document.querySelectorAll('.cam-quality-btn')),
  fsPill: document.getElementById('fs-pill'),
  toast: document.getElementById('toast'),
};

const state = {
  live: false,
  starting: false,
  stopping: false,
  connected: false,
  viewers: 0,
  sentFrames: 0,
  sentBytes: 0,
  mime: '',
  error: '',
  errorAuth: false,
  authRequired: false,
  status: null,
  statusLoaded: false,
  remoteLive: null,
  busyHandled: false,
  startSeq: 0,
  facing: 'user',
  quality: '720p',
  audio: true,
  stream: null,
  recorder: null,
  socket: null,
  sendChain: Promise.resolve(),
  startedAt: 0,
  timer: 0,
  pollTimer: 0,
  toastTimer: 0,
  wakeLock: null,
  // 同步/看门狗
  restarting: false,
  noViewerSince: 0,
  disconnectedSince: 0,
  watchdogTimer: 0,
  orientationTimer: 0,
  noViewerStopMs: NO_VIEWER_STOP_MS,
  disconnectStopMs: DISCONNECT_STOP_MS,
};

/* ------------------------------------------------------------------ 小工具 */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function formatClock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function toast(message, { type = 'info', timeout = 3400 } = {}) {
  if (!els.toast || !message) return;
  els.toast.textContent = message;
  els.toast.className = `cam-toast is-${type}`;
  els.toast.hidden = false;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toastTimer = 0;
    els.toast.hidden = true;
  }, timeout);
}

function setError(message, { auth = false } = {}) {
  state.error = message || '';
  state.errorAuth = Boolean(message && auth);
  els.errBox.hidden = !message;
  els.errText.textContent = message || '';
  els.loginLink.hidden = !state.errorAuth;
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 非 HTTPS 时 clipboard 不可用，走下面兜底 */
  }
  try {
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    input.setSelectionRange(0, input.value.length);
    const ok = document.execCommand('copy');
    input.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ 地址 */

function loginUrl() {
  return `${location.origin}/#/talk`;
}

/** 手机应改用的 HTTPS 地址：优先用 /api/talk/status 的 httpsReady/httpsPort/lanIp，失败退回 8443 */
function httpsUrl() {
  const status = state.status || {};
  const host = status.lanIp || status.mdnsHost || location.hostname || '127.0.0.1';
  const port = Number(status.httpsPort) || DEFAULT_HTTPS_PORT;
  return `https://${host}:${port}/camera.html`;
}

/* ------------------------------------------------------------- 状态与人数 */

function applyStatus(status) {
  if (!status || typeof status !== 'object') return;
  state.status = { ...(state.status || {}), ...status };
  // 观看直播的接收端 = role=view 的连接数（role=play 只收喊话音频，不算看画面）
  state.viewers = Number(state.status.viewers) || 0;
  const live = state.status.live;
  state.remoteLive = live && live.clientId && live.clientId !== getClientId() ? live : null;
  paintViewers();
  if (els.busyHint) {
    const busy = Boolean(state.remoteLive) && !state.live;
    els.busyHint.hidden = !busy;
    if (busy) {
      els.busyHint.textContent = `另一台设备正在直播（${state.remoteLive.name || '手机摄像头'}），同一时间只允许一台手机直播。`;
    }
  }
  paintSecure();
}

/** 拉取 /api/talk/status：拿 httpsReady/httpsPort/lanIp、接收端人数，并顺便检测登录状态 */
async function refreshStatus() {
  try {
    const status = await apiFetch('/api/talk/status', { auth: true, handle401: false });
    state.authRequired = false;
    state.statusLoaded = true;
    if (state.errorAuth) setError('');
    applyStatus(status);
    paint();
    return status;
  } catch (error) {
    if (error?.status === 401) {
      state.authRequired = true;
      state.statusLoaded = true;
      if (!state.live) setError(AUTH_MESSAGE, { auth: true });
      paint();
    }
    return null;
  }
}

/* ------------------------------------------------------------------ 绘制 */

function paintConnection() {
  const httpReady = Boolean(state.statusLoaded) && !state.authRequired;
  els.connDot.classList.toggle('is-ok', !state.live && (state.connected || httpReady));
  els.connDot.classList.toggle('is-live', state.live);
  els.connDot.classList.toggle('is-warn', !state.live && state.authRequired);
  if (state.live) {
    els.connText.textContent = state.connected ? '直播中 · 服务器已连接' : '直播中 · 正在重连服务器…';
  } else if (state.starting) {
    els.connText.textContent = '正在连接直播服务…';
  } else if (state.connected || httpReady) {
    els.connText.textContent = '服务器已连接';
  } else if (state.authRequired) {
    els.connText.textContent = '未登录中控台，无法直播';
  } else {
    els.connText.textContent = '正在连接服务器…';
  }
}

function paintToggle() {
  const busy = state.starting || state.stopping;
  els.toggle.disabled = busy;
  els.toggle.classList.toggle('is-live', state.live);
  els.toggle.classList.toggle('is-idle', !state.live);
  els.toggle.classList.toggle('is-busy', busy);
  const label = state.stopping
    ? '正在停止…'
    : state.starting
      ? '正在开始…'
      : state.live
        ? '停止直播'
        : '开始直播';
  const html = `${iconHTML(state.live ? 'stop' : 'broadcast', 22)}<span>${label}</span>`;
  if (els.toggle.dataset.render !== html) {
    els.toggle.innerHTML = html;
    els.toggle.dataset.render = html;
  }
}

function paintPreview() {
  const hasStream = Boolean(state.stream);
  els.preview.classList.toggle('is-live', state.live);
  els.preview.classList.toggle('has-stream', hasStream);
  els.placeholder.hidden = hasStream;
  els.liveBadge.hidden = !state.live;
  els.clock.hidden = !state.live;
  els.statPill.hidden = !(state.live && state.sentFrames > 0);
  els.statText.textContent = `已发送 ${state.sentFrames} 片 · ${formatBytes(state.sentBytes)}`;
}

function paintViewers() {
  els.viewersText.textContent = `观看端 ${state.viewers}`;
  els.viewersPill.hidden = !state.live && state.viewers === 0;
  if (state.live && state.viewers === 0) {
    const waited = state.noViewerSince ? Date.now() - state.noViewerSince : 0;
    const left = Math.max(0, Math.ceil((state.noViewerStopMs - waited) / 1000));
    els.viewerWarn.hidden = false;
    els.viewerWarn.textContent = `电脑接收端不在线：约 ${left} 秒后自动停止直播（接收端重新连上会继续）`;
  } else if (state.live && !state.connected) {
    els.viewerWarn.hidden = false;
    els.viewerWarn.textContent = '与服务器的连接中断，正在自动重连…';
  } else {
    els.viewerWarn.hidden = true;
  }
}

/** 看门狗：负责「电脑端断了手机还在传」的同步问题 */
function startWatchdog() {
  if (state.watchdogTimer) return;
  state.noViewerSince = 0;
  state.disconnectedSince = 0;
  state.watchdogTimer = setInterval(tickWatchdog, 1000);
}

function stopWatchdog() {
  if (state.watchdogTimer) {
    clearInterval(state.watchdogTimer);
    state.watchdogTimer = 0;
  }
  state.noViewerSince = 0;
  state.disconnectedSince = 0;
}

function tickWatchdog() {
  if (!state.live || state.restarting || state.stopping) {
    state.noViewerSince = 0;
    state.disconnectedSince = 0;
    return;
  }
  const now = Date.now();
  if (state.connected) {
    state.disconnectedSince = 0;
  } else if (!state.disconnectedSince) {
    state.disconnectedSince = now;
  }
  if (state.viewers > 0) {
    state.noViewerSince = 0;
  } else if (!state.noViewerSince) {
    state.noViewerSince = now;
  }
  paintViewers();
  if (state.disconnectedSince && now - state.disconnectedSince >= state.disconnectStopMs) {
    setError('与服务器的连接中断太久，直播已自动停止，请检查网络后重试');
    toast('与服务器断开太久，直播已自动停止', { type: 'error', timeout: 6000 });
    stopLive({ silent: true, immediate: true });
    return;
  }
  if (state.noViewerSince && now - state.noViewerSince >= state.noViewerStopMs) {
    setError('电脑接收端已离线，直播已自动停止。请确认电脑接收端在运行后重试');
    toast('电脑接收端离线，直播已自动停止', { type: 'error', timeout: 6000 });
    stopLive({ silent: true, immediate: true });
  }
}

function paintControls() {
  const live = state.live;
  els.flipLabel.textContent = state.facing === 'user' ? '前置摄像头' : '后置摄像头';
  els.flipBtn.disabled = state.starting && !state.live;
  els.audioToggle.disabled = live;
  els.audioSwitch.classList.toggle('is-disabled', live);
  for (const btn of els.qualityButtons) {
    btn.disabled = live;
    const active = btn.dataset.quality === state.quality;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  }
  els.ctlNote.textContent = live
    ? '直播中可以直接切换前后摄像头（会短暂断开约 1 秒）；画质和声音需停止直播后修改。'
    : '画质越高越清晰，也更占网络带宽。声音默认开启；切换/画质会在开始直播时生效。';
}

function paintSecure() {
  const secure = Boolean(window.isSecureContext);
  els.secureBanner.hidden = secure;
  if (!secure) els.secureUrl.textContent = httpsUrl();
  return secure;
}

function paint() {
  paintConnection();
  paintToggle();
  paintPreview();
  paintViewers();
  paintControls();
  paintSecure();
}

function renderTimer() {
  if (!els.clock) return;
  const elapsed = state.live && state.startedAt ? Date.now() - state.startedAt : 0;
  els.clock.textContent = formatClock(elapsed);
  els.statPill.hidden = !(state.live && state.sentFrames > 0);
  els.statText.textContent = `已发送 ${state.sentFrames} 片 · ${formatBytes(state.sentBytes)}`;
}

function startTimer() {
  stopTimer();
  renderTimer();
  state.timer = setInterval(renderTimer, 500);
}

function stopTimer() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = 0;
  }
  if (els.clock) els.clock.textContent = '00:00';
}

/* ------------------------------------------------------- 媒体采集 / 录像 */

function pickMime() {
  if (typeof window.MediaRecorder !== 'function') return '';
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported?.(mime)) return mime;
    } catch {
      /* 某些浏览器 isTypeSupported 会抛异常，继续试下一个 */
    }
  }
  return '';
}

async function acquireStream() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    throw new LiveError('当前浏览器不支持摄像头采集，请用新版手机 Chrome / Safari 或 Edge 打开本页');
  }
  const quality = QUALITIES[state.quality] || QUALITIES['720p'];
  const audio = state.audio ? { echoCancellation: true, noiseSuppression: true } : false;
  const video = {
    facingMode: { ideal: state.facing },
    width: { ideal: quality.width },
    height: { ideal: quality.height },
  };
  try {
    return await navigator.mediaDevices.getUserMedia({ video, audio });
  } catch (error) {
    // 个别机型不支持用户指定的分辨率：去掉画质约束再试一次
    if (error?.name === 'OverconstrainedError' || error?.name === 'ConstraintNotSatisfiedError') {
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: state.facing } }, audio });
    }
    throw error;
  }
}

function cameraErrorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '摄像头/麦克风权限被拒绝：请点浏览器地址栏的相机图标，允许本站使用摄像头和麦克风后重试';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '没有检测到摄像头：请确认手机有可用摄像头后再试';
    case 'NotReadableError':
    case 'TrackStartError':
      return '摄像头被其他应用占用：请关闭其他正在使用摄像头的应用后重试';
    case 'OverconstrainedError':
      return '当前摄像头不支持所选画质，请换一档画质后重试';
    case 'AbortError':
      return '摄像头启动被中断，请重试';
    default:
      if (error instanceof LiveError) return error.message;
      return error?.message ? `无法打开摄像头：${error.message}` : '无法打开摄像头，请重试';
  }
}

function attachPreview(stream) {
  try {
    els.video.srcObject = stream;
    const played = els.video.play?.();
    if (played && typeof played.catch === 'function') played.catch(() => {});
  } catch {
    /* 预览失败不影响录像 */
  }
}

function watchStream(stream) {
  for (const track of stream.getTracks()) {
    track.addEventListener?.('ended', () => {
      if (!state.live) return;
      setError('摄像头/麦克风采集已中断（可能被其他应用占用），直播已停止');
      toast('设备采集中断，直播已停止', { type: 'error', timeout: 5000 });
      stopLive({ silent: true, immediate: true });
    }, { once: true });
  }
}

function stopStream() {
  const stream = state.stream;
  state.stream = null;
  if (stream) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* 忽略 */
      }
    }
  }
  try {
    if (els.video) els.video.srcObject = null;
  } catch {
    /* 忽略 */
  }
}

/**
 * 直播中热切换采集（切换前后摄像头、旋转屏幕适配）：
 * 停旧录制 → 通知服务端结束旧会话 → 重新采集 → 重新发 start 并开始录制。
 * 接收端会自动按新会话重建画面；中间会有约 1 秒黑屏。
 */
async function restartCapture({ reason = '', facing = null } = {}) {
  if (!state.live || state.restarting || state.stopping) return false;
  state.restarting = true;
  const previousFacing = state.facing;
  if (facing) state.facing = facing;
  const seq = state.startSeq + 1;
  state.startSeq = seq;
  paint();
  try {
    // 1. 停旧录制，尽量把最后一片发出去
    const oldRecorder = state.recorder;
    state.recorder = null;
    if (oldRecorder && oldRecorder.state !== 'inactive') {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        oldRecorder.addEventListener('stop', finish, { once: true });
        oldRecorder.addEventListener('error', finish, { once: true });
        setTimeout(finish, 1400);
        try {
          oldRecorder.stop();
        } catch {
          finish();
        }
      });
    }
    await Promise.race([state.sendChain, delay(1400)]);

    // 2. 通知服务端结束旧直播会话（接收端先收画面，随后按新会话重建）
    try {
      if (state.socket?.connected) state.socket.send({ type: 'stop' });
    } catch {
      /* 忽略 */
    }
    await delay(120);

    // 3. 停旧轨道后重新采集（部分手机同时开两个摄像头会报占用）
    stopStream();
    let stream = null;
    try {
      stream = await acquireStream();
    } catch (error) {
      if (facing) {
        // 切摄像头失败：回退到原来的摄像头再试一次，尽量不中断直播
        state.facing = previousFacing;
        try {
          stream = await acquireStream();
        } catch {
          stream = null;
        }
      }
      if (!stream) throw error;
      toast('切换摄像头失败，已继续使用原来的摄像头', { type: 'warn', timeout: 4200 });
    }
    if (state.startSeq !== seq || !state.live || state.stopping) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* 忽略 */
        }
      }
      return false;
    }
    state.stream = stream;
    watchStream(stream);
    attachPreview(stream);
    const recorder = createRecorder(stream);
    state.recorder = recorder;
    state.sendChain = Promise.resolve();
    if (!sendStartMessage()) throw new LiveError('直播连接已断开，无法恢复直播');
    recorder.start(RECORDER_SLICE_MS);
    setError('');
    if (reason) toast(reason, { type: 'success', timeout: 2200 });
    return true;
  } catch (error) {
    const message = cameraErrorMessage(error);
    setError(message);
    toast(message, { type: 'error', timeout: 6000 });
    stopLive({ silent: true, immediate: true });
    return false;
  } finally {
    state.restarting = false;
    paint();
  }
}

/** 切换前后摄像头：未开播时只记住选择；直播中直接热切换 */
async function flipCamera() {
  if (state.starting) return false;
  const next = state.facing === 'user' ? 'environment' : 'user';
  if (!state.live) {
    state.facing = next;
    paint();
    toast(
      state.facing === 'user' ? '已选择前置摄像头，开始直播后生效' : '已选择后置摄像头，开始直播后生效',
      { type: 'info', timeout: 2200 },
    );
    return true;
  }
  return restartCapture({ facing: next, reason: `已切换到${next === 'user' ? '前置' : '后置'}摄像头` });
}

/** 手机旋转后：P 页布局由 CSS 自适应，正在直播时重新采集一次，让编码方向跟上屏幕 */
function scheduleOrientationAdapt() {
  if (state.orientationTimer) clearTimeout(state.orientationTimer);
  state.orientationTimer = setTimeout(() => {
    state.orientationTimer = 0;
    if (!state.live || state.restarting || state.stopping) return;
    if (document.visibilityState !== 'visible') return;
    restartCapture({ reason: '已适配屏幕方向' });
  }, ORIENTATION_DEBOUNCE_MS);
}

/** 点击预览：进入/退出全屏（不支持全屏 API 的浏览器用页面内全屏兜底） */
async function togglePreviewFullscreen() {
  const preview = els.preview;
  if (document.fullscreenElement) {
    try {
      await document.exitFullscreen();
    } catch {
      /* 忽略 */
    }
    return;
  }
  if (document.body.classList.contains('cam-preview-full')) {
    document.body.classList.remove('cam-preview-full');
    return;
  }
  if (preview?.requestFullscreen) {
    try {
      await preview.requestFullscreen({ navigationUI: 'hide' });
      return;
    } catch {
      /* 走页面内全屏兜底 */
    }
  }
  document.body.classList.add('cam-preview-full');
  toast('点击预览可退出全屏', { type: 'info', timeout: 2600 });
}

/** 分片必须串行 arrayBuffer() 后发送，保证 WebM 分片顺序 */
function enqueueChunk(blob) {
  if (!blob || !blob.size) return;
  state.sendChain = state.sendChain
    .then(async () => {
      let buffer = null;
      try {
        buffer = await blob.arrayBuffer();
      } catch {
        return;
      }
      if (!buffer || !buffer.byteLength) return;
      const socket = state.socket;
      if (!socket || !socket.connected) return;
      if (socket.sendAudio(buffer)) {
        state.sentFrames += 1;
        state.sentBytes += buffer.byteLength;
      }
    })
    .catch(() => {});
}

function createRecorder(stream) {
  if (typeof window.MediaRecorder !== 'function') {
    throw new LiveError('当前浏览器不支持网页录像（MediaRecorder），请用新版手机 Chrome / Safari 打开');
  }
  const mime = pickMime();
  const quality = QUALITIES[state.quality] || QUALITIES['720p'];
  const options = { videoBitsPerSecond: quality.bitrate };
  if (state.audio) options.audioBitsPerSecond = AUDIO_BITRATE;
  if (mime) options.mimeType = mime;

  let recorder;
  try {
    recorder = new MediaRecorder(stream, options);
  } catch {
    // 某些机型/编码组合会拒绝带 mime 的构造参数：退回浏览器默认编码
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      throw new LiveError('当前浏览器不支持网页录像（MediaRecorder），请用新版手机 Chrome / Safari 打开');
    }
  }
  state.mime = recorder.mimeType || mime || 'video/webm';
  if (!/^video\/webm/i.test(state.mime)) {
    throw new LiveError('当前浏览器录像格式不是 WebM，电脑接收端无法播放。请用 Android Chrome 或电脑 Chrome 打开本页');
  }

  recorder.addEventListener('dataavailable', (event) => {
    enqueueChunk(event.data);
  });
  recorder.addEventListener('error', (event) => {
    const detail = event?.error?.message || event?.error?.name || '';
    setError(detail ? `录像出错：${detail}` : '录像出错，直播已停止');
    toast('录像出错，直播已停止', { type: 'error', timeout: 5000 });
    stopLive({ silent: true, immediate: true });
  });
  return recorder;
}

/* ------------------------------------------------------- 屏幕常亮（唤醒锁） */

async function requestWakeLock() {
  try {
    const lock = await navigator.wakeLock?.request('screen');
    if (!lock) return;
    state.wakeLock = lock;
    lock.addEventListener?.('release', () => {
      if (state.wakeLock === lock) state.wakeLock = null;
      // 系统在切后台/锁屏时会自动释放；回到前台且还在直播就重新申请
      if (state.live && !state.wakeLock && document.visibilityState === 'visible') {
        requestWakeLock();
      }
    });
  } catch {
    state.wakeLock = null;
  }
}

function releaseWakeLock() {
  const lock = state.wakeLock;
  state.wakeLock = null;
  try {
    const released = lock?.release?.();
    // release() 返回 Promise：失败（例如已被系统释放）也要 catch，避免未处理拒绝
    if (released && typeof released.catch === 'function') released.catch(() => {});
  } catch {
    /* 忽略 */
  }
}

/* ------------------------------------------------------------- 连接服务器 */

function videoSettings() {
  try {
    const settings = state.stream?.getVideoTracks?.()[0]?.getSettings?.() || {};
    return { width: Number(settings.width) || 0, height: Number(settings.height) || 0 };
  } catch {
    return { width: 0, height: 0 };
  }
}

function sendStartMessage() {
  const socket = state.socket;
  if (!socket || !socket.connected) return false;
  const { width, height } = videoSettings();
  return socket.send({
    type: 'start',
    mime: state.mime || pickMime() || 'video/webm',
    width,
    height,
  });
}

function connectSocket() {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = 0;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    const socket = new CameraSocket({
      role: 'camera',
      name: '手机摄像头',
      clientId: getClientId(),
      onOpen: () => {
        const reconnected = !state.connected;
        state.connected = true;
        paint();
        if (state.live) {
          // 断线重连后服务器已丢掉旧的直播会话：重新发一次 start
          sendStartMessage();
          if (reconnected) toast('已重新连接服务器，直播继续', { type: 'success', timeout: 2600 });
        }
        settle(resolve, socket);
      },
      onStatus: (status) => {
        applyStatus(status);
        paint();
      },
      onError: (message) => {
        if (!message) return;
        // 服务器下发的业务错误在 onMessage 里按 code 处理；这里只提示断线重连
        if (settled && state.live && /断开|重连/.test(message)) {
          toast(message, { type: 'warn', timeout: 3600 });
        }
      },
      onMessage: (message) => {
        if (message?.type !== 'error') return;
        if (message.code === 'LIVE_BUSY') {
          handleLiveBusy(message.message);
        } else if (message.code === 'TALKER_BUSY') {
          setError('已有其他设备在说话，请稍后再开始直播');
        } else if (message.code === 'UNAUTHORIZED') {
          state.authRequired = true;
          setError(AUTH_MESSAGE, { auth: true });
        } else if (message.message) {
          setError(message.message);
        }
      },
      onClose: () => {
        state.connected = false;
        paint();
        if (!settled) {
          settle(reject, new LiveError('无法连接直播服务：请确认手机和电脑在同一网络；若启用了 PIN，请先在中控台登录一次（/#/talk）'));
          try {
            socket.close();
          } catch {
            /* 忽略 */
          }
          return;
        }
        if (state.live) toast('与服务器的连接断开，正在自动重连…', { type: 'warn', timeout: 3600 });
      },
    });

    timer = setTimeout(() => {
      settle(reject, new LiveError('连接直播服务超时：请确认手机和电脑在同一网络；若启用了 PIN，请先在中控台登录一次（/#/talk）'));
      try {
        socket.close();
      } catch {
        /* 忽略 */
      }
    }, OPEN_TIMEOUT_MS);

    state.socket = socket;
    socket.connect();
  });
}

function handleLiveBusy(message) {
  if (state.busyHandled) return;
  state.busyHandled = true;
  const text = message || '另一台设备正在直播，请稍后再试（同一时间只允许一台手机直播）';
  setError(text);
  toast(text, { type: 'warn', timeout: 6000 });
  stopLive({ silent: true, immediate: true });
}

/* ------------------------------------------------------------- 开始 / 停止 */

function cleanupFailedStart() {
  state.starting = false;
  const recorder = state.recorder;
  state.recorder = null;
  if (recorder && recorder.state !== 'inactive') {
    try {
      recorder.stop();
    } catch {
      /* 忽略 */
    }
  }
  try {
    state.socket?.close();
  } catch {
    /* 忽略 */
  }
  state.socket = null;
  state.connected = false;
  stopStream();
  releaseWakeLock();
  stopTimer();
  state.sendChain = Promise.resolve();
}

async function startLive() {
  if (state.live || state.starting || state.stopping) return;
  state.starting = true;
  state.busyHandled = false;
  state.sentFrames = 0;
  state.sentBytes = 0;
  state.mime = '';
  setError('');
  // 每轮开始直播一个序号：页面隐藏/停止时递增，用来取消还在等权限/等连接的旧流程
  const seq = state.startSeq + 1;
  state.startSeq = seq;
  const assertActive = () => {
    if (state.startSeq !== seq) throw new LiveError('开始直播已取消', { cancelled: true });
  };
  paint();

  try {
    if (!window.isSecureContext) {
      paintSecure();
      const url = httpsUrl();
      throw new LiveError(`当前页面不是 HTTPS，浏览器不允许使用摄像头。请让手机改用 ${url} 打开本页`);
    }

    // 预检：登录状态 / 是否已有别的手机在直播（顺便拿接收端人数与 HTTPS 信息）
    const status = await refreshStatus();
    assertActive();
    if (!status && state.authRequired) throw new LiveError(AUTH_MESSAGE);
    if (status?.live && status.live.clientId && status.live.clientId !== getClientId()) {
      throw new LiveError(`另一台设备正在直播（${status.live.name || '手机摄像头'}），同一时间只允许一台手机直播`);
    }

    // 1. 摄像头 + 麦克风
    const stream = await acquireStream();
    assertActive();
    state.stream = stream;
    watchStream(stream);
    attachPreview(stream);
    await requestWakeLock();

    // 2. 建立直播连接，等 open
    const socket = await connectSocket();
    assertActive();
    state.socket = socket;

    // 3. 录像器（先构造，拿到真实 mime）
    const recorder = createRecorder(stream);
    state.recorder = recorder;
    state.sendChain = Promise.resolve();

    // 4. 先发 start，再开始录像
    if (!sendStartMessage()) throw new LiveError('直播连接已断开，请重试');
    assertActive();
    recorder.start(RECORDER_SLICE_MS);

    state.live = true;
    state.starting = false;
    state.startedAt = Date.now();
    startTimer();
    startWatchdog();
    paint();
    refreshStatus().catch(() => {});

    if (!state.viewers) {
      toast(
        `直播已开始，但还没有电脑接收端在线：${Math.round(state.noViewerStopMs / 1000)} 秒内仍没有会自动停止直播`,
        { type: 'warn', timeout: 6500 },
      );
    } else {
      toast('直播已开始，电脑接收端会自动全屏播放', { type: 'success', timeout: 3000 });
    }
  } catch (error) {
    cleanupFailedStart();
    paint();
    if (error?.cancelled) return;
    // 服务端返回 LIVE_BUSY 时以它给出的文案为准
    const message = state.busyHandled && state.error ? state.error : cameraErrorMessage(error);
    setError(message, { auth: state.authRequired || /登录|PIN/.test(message) });
    toast(message, { type: 'error', timeout: 6000 });
  }
}

/**
 * 停止直播：recorder.stop() → 等最后分片发完 → 发 stop → 关 socket → 停 track
 * @param {{silent?: boolean, immediate?: boolean}} [options] immediate=true 用于页面隐藏/异常，不等待网络
 */
async function stopLive({ silent = false, immediate = false } = {}) {
  if (state.stopping) return;
  const wasLive = state.live || state.starting;
  state.startSeq += 1; // 取消仍在等待权限/连接中的开始流程
  state.stopping = true;
  state.live = false;
  state.starting = false;
  paint();

  const recorder = state.recorder;
  const socket = state.socket;
  state.recorder = null;

  // 1. 停止录像（stop 事件前还会派发最后一片 dataavailable）
  if (recorder && recorder.state !== 'inactive') {
    const stopped = new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      recorder.addEventListener('stop', finish, { once: true });
      recorder.addEventListener('error', finish, { once: true });
      setTimeout(finish, immediate ? 400 : 2500);
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });
    if (!immediate) await stopped;
  }

  // 2. 等排队的最后几个分片真正发出去
  if (!immediate) {
    try {
      await Promise.race([state.sendChain, delay(FLUSH_TIMEOUT_MS)]);
    } catch {
      /* 忽略 */
    }
  }

  // 3. 通知服务端结束 → 关闭连接 → 释放摄像头
  try {
    if (socket?.connected) socket.send({ type: 'stop' });
  } catch {
    /* 忽略 */
  }
  try {
    socket?.close();
  } catch {
    /* 忽略 */
  }
  if (state.socket === socket) state.socket = null;
  state.connected = false;
  stopStream();
  state.sendChain = Promise.resolve();
  stopTimer();
  stopWatchdog();
  state.startedAt = 0;
  releaseWakeLock();
  state.stopping = false;
  paint();
  if (wasLive && !silent) toast('已停止直播', { type: 'info', timeout: 1800 });
}

/* ------------------------------------------------------------- 页面卸载清理 */

function cleanupAll() {
  // 页面关闭/切后台：不等待网络，尽快停止录制、释放摄像头、关闭 socket
  state.startSeq += 1;
  state.live = false;
  state.starting = false;
  state.stopping = false;
  const recorder = state.recorder;
  state.recorder = null;
  if (recorder && recorder.state !== 'inactive') {
    try {
      recorder.stop();
    } catch {
      /* 忽略 */
    }
  }
  try {
    if (state.socket?.connected) state.socket.send({ type: 'stop' });
  } catch {
    /* 忽略 */
  }
  try {
    state.socket?.close();
  } catch {
    /* 忽略 */
  }
  state.socket = null;
  state.connected = false;
  stopStream();
  stopTimer();
  stopWatchdog();
  if (state.orientationTimer) {
    clearTimeout(state.orientationTimer);
    state.orientationTimer = 0;
  }
  document.body.classList.remove('cam-preview-full');
  state.startedAt = 0;
  releaseWakeLock();
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = 0;
  }
}

function onVisibilityChange() {
  if (document.visibilityState !== 'hidden') return;
  releaseWakeLock();
  if (!state.live && !state.starting) return;
  const wasLive = state.live;
  stopLive({ silent: true, immediate: true });
  if (wasLive) toast('页面切到后台，直播已自动停止', { type: 'info', timeout: 4200 });
}

/* ---------------------------------------------------------------- 事件绑定 */

els.toggle.addEventListener('click', () => {
  if (state.live || state.stopping) {
    stopLive();
  } else {
    startLive();
  }
});

els.flipBtn.addEventListener('click', () => {
  flipCamera();
});

els.audioToggle.addEventListener('change', () => {
  if (state.live) {
    els.audioToggle.checked = state.audio;
    return;
  }
  state.audio = els.audioToggle.checked;
  paint();
});

for (const btn of els.qualityButtons) {
  btn.addEventListener('click', () => {
    if (state.live) {
      toast('直播中不能修改画质，请先停止直播', { type: 'warn', timeout: 3000 });
      return;
    }
    const next = btn.dataset.quality;
    if (!QUALITIES[next] || next === state.quality) return;
    state.quality = next;
    paint();
    toast(`画质：${QUALITIES[next].label}（${next}）`, { type: 'info', timeout: 1800 });
  });
}

els.secureCopy.addEventListener('click', async () => {
  const url = httpsUrl();
  const ok = await copyText(url);
  toast(ok ? '已复制 HTTPS 地址，用手机浏览器打开即可' : url, { type: ok ? 'success' : 'info', timeout: 4000 });
});

// 点击预览进/出全屏（预览太小 / 想看得更清楚时用）
els.preview?.addEventListener('click', () => {
  togglePreviewFullscreen();
});

// 手机旋转：CSS 自适应布局；直播中重新采集一次，让编码画面方向跟上屏幕
const orientationQuery = window.matchMedia?.('(orientation: landscape)');
if (orientationQuery?.addEventListener) {
  orientationQuery.addEventListener('change', scheduleOrientationAdapt);
} else {
  window.addEventListener('orientationchange', scheduleOrientationAdapt);
}

window.addEventListener('pagehide', cleanupAll);
document.addEventListener('visibilitychange', onVisibilityChange);

/* ----------------------------------------------------------- 调试钩子 / 启动 */

window.__tmCamera = () => ({
  live: state.live,
  connected: state.connected,
  viewers: state.viewers,
  sentFrames: state.sentFrames,
  sentBytes: state.sentBytes,
  mime: state.mime,
  error: state.error,
  facing: state.facing,
  restarting: state.restarting,
  quality: state.quality,
  audio: state.audio,
  noViewerMs: state.noViewerSince ? Date.now() - state.noViewerSince : 0,
});
window.__tmCameraStart = () => startLive();
window.__tmCameraStop = () => stopLive();
window.__tmCameraFlip = () => flipCamera();
// 测试/排错用：缩短「无接收端自动停止」的宽限期
window.__tmCameraSetGrace = ({ noViewerMs = 0, disconnectMs = 0 } = {}) => {
  if (Number(noViewerMs) > 0) state.noViewerStopMs = Number(noViewerMs);
  if (Number(disconnectMs) > 0) state.disconnectStopMs = Number(disconnectMs);
};

// 默认选中的画质与 HTML 中 aria-checked 保持一致（高清 720p）
if (!QUALITY_ORDER.includes(state.quality)) state.quality = '720p';

paint();
refreshStatus().finally(() => paint());
state.pollTimer = setInterval(() => {
  refreshStatus();
}, POLL_INTERVAL_MS);
