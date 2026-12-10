/**
 * 实时喊话页
 * 手机（或任何带麦克风的浏览器）当话筒 → 服务器转发 → 电脑播放端窗口用本机声卡放出来
 * - 手机端必须通过 HTTPS 访问（浏览器安全限制），电脑本机可用 http://127.0.0.1
 * - 电脑播放端是独立小窗口，可最小化但不能关闭
 */
import { h, copyText } from '../util.js';
import { icon } from '../icons.js';
import { api } from '../api.js';
import { badge, card, pageHead, runAction, setBusy, toast } from '../ui.js';
import { TalkSocket, startMicCapture, canUseMicrophone } from '../talk-client.js';
import { getClientId } from '../presence.js';

export const id = 'talk';
export const title = '实时喊话';

const BAR_COUNT = 18;

const state = {
  talking: false,
  socket: null,
  mic: null,
  startedAt: 0,
  frames: 0,
  timer: null,
  pollTimer: null,
  status: null,
  statusLoaded: false,
  level: 0,
  targetLevel: 0,
  raf: 0,
  wakeLock: null,
  cleanupBound: false,
  ui: {},
};

export function render(view, ctx) {
  view.innerHTML = '';
  state.ui = { rerender: ctx.rerender };

  const banner = secureBanner();
  const head = pageHead({
    title: '实时喊话',
    desc: '手机当话筒、电脑当喇叭 · 同一 WiFi 内实时传声（手机需用 HTTPS 地址）',
    actions: [
      h('button', {
        class: 'btn btn-ghost',
        type: 'button',
        onClick: () => refreshStatus({ manual: true }),
      }, icon('refresh', 16), '刷新状态'),
    ],
  });
  const nodes = [head];
  if (banner) nodes.push(banner);
  nodes.push(
    h('div', { class: 'talk-grid' },
      playerCard(ctx),
      talkerCard(ctx),
    ),
    helpCard(),
  );
  view.append(...nodes);

  startPolling();
  bindCleanup();
  paint();
  paintStatus();
}

/* ------------------------------------------------------------ 安全连接提示 */

function talkPanelUrl() {
  const status = state.status;
  if (!status) return '';
  if (!status.httpsReady || !status.httpsPort) return '';
  const host = status.lanIp || status.mdnsHost || location.hostname;
  return `https://${host}:${status.httpsPort}/#/talk`;
}

function secureBanner() {
  if (canUseMicrophone()) return null;
  const url = talkPanelUrl();
  const body = h('div', { class: 'talk-warn-body' },
    h('strong', { text: '手机麦克风需要 HTTPS 地址' }),
    h('p', { text: '当前页面不是安全连接（http），浏览器会禁止网页使用麦克风。' }),
    url
      ? h('p', {}, h('span', { text: '请手机改用：' }), h('code', { class: 'talk-url', text: url }))
      : h('p', { text: '服务器还没有启用 HTTPS：在电脑上运行 tools\\make-cert.bat 生成证书，然后重启服务器。' }),
    url
      ? h('button', {
        class: 'link-btn',
        type: 'button',
        onClick: async () => {
          const ok = await copyText(url);
          toast(ok ? '已复制 HTTPS 地址，发到手机打开即可' : url, { type: ok ? 'success' : 'info' });
        },
      }, '复制 HTTPS 地址')
      : null,
  );
  return h('div', { class: 'talk-warn' }, icon('warn', 18), body);
}

/* ---------------------------------------------------------- 电脑播放端卡片 */

function playerCard(ctx) {
  const listenerBadge = badge('播放端 0 台', 'neutral', 'speaker');
  state.ui.listenerBadge = listenerBadge;
  const hint = h('p', { class: 'talk-note', text: '打开后保持窗口开着（可最小化）；关掉窗口 = 电脑不再出声。' });
  const httpsText = h('span', { class: 'talk-status-value', text: '检测中…' });
  const playersText = h('span', { class: 'talk-status-value', text: '0 台' });
  state.ui.httpsText = httpsText;
  state.ui.playersText = playersText;

  const openBtn = h('button', { class: 'btn btn-primary', type: 'button' },
    icon('volume', 16), '打开电脑播放端');
  openBtn.addEventListener('click', () => openPlayerWindow());

  return card({
    title: '① 电脑播放端（在接音箱的电脑上开）',
    desc: '用这台电脑的声卡播放手机的声音',
    iconName: 'speaker',
    className: 'talk-card',
    children: [
      h('div', { class: 'talk-actions' }, openBtn, listenerBadge),
      h('div', { class: 'talk-status-list' },
        h('div', { class: 'talk-status-row' },
          icon('shield', 14),
          h('span', { class: 'talk-status-label', text: 'HTTPS（手机麦克风）' }),
          httpsText,
        ),
        h('div', { class: 'talk-status-row' },
          icon('speaker', 14),
          h('span', { class: 'talk-status-label', text: '已连接的播放端' }),
          playersText,
        ),
      ),
      hint,
      h('a', {
        class: 'link-btn',
        href: '/player.html',
        target: '_blank',
        rel: 'noopener',
      }, '弹窗被拦截？在新标签页打开播放端'),
    ],
  });
}

function openPlayerWindow() {
  let win = null;
  try {
    win = window.open('/player.html', 'timemane_player', 'width=480,height=580,resizable=yes,scrollbars=yes');
  } catch {
    win = null;
  }
  if (!win) {
    toast('浏览器拦截了弹出窗口', {
      type: 'warn',
      detail: '请在地址栏右侧允许本站弹出窗口，或点下面的「在新标签页打开播放端」',
      timeout: 6000,
    });
    return;
  }
  try {
    win.focus();
  } catch {
    /* 忽略 */
  }
}

/* ------------------------------------------------------------ 手机说话卡片 */

function talkerCard(ctx) {
  const level = h('div', { class: 'talk-level', 'aria-hidden': 'true' });
  const bars = [];
  for (let i = 0; i < BAR_COUNT; i += 1) {
    const bar = h('span', {});
    level.appendChild(bar);
    bars.push(bar);
  }
  state.ui.levelBars = bars;

  const pttBtn = h('button', {
    class: 'talk-ptt',
    type: 'button',
    onClick: () => toggleTalking(ctx),
  },
  h('span', { class: 'talk-ptt-icon' }, icon('mic', 30)),
  h('span', { class: 'talk-ptt-text', text: '开始说话' }),
  h('span', { class: 'talk-ptt-sub', text: '点一下开始，说完再点一下停止' }),
  );
  state.ui.pttBtn = pttBtn;

  const timerText = h('span', { class: 'talk-timer', text: '--:--' });
  const framesText = h('span', { class: 'muted small', text: '就绪' });
  state.ui.timerText = timerText;
  state.ui.framesText = framesText;

  const busyText = h('p', { class: 'talk-note', text: '另一台设备正在说话时，这里会暂时不可用。' });
  state.ui.busyText = busyText;

  return card({
    title: '② 手机说话',
    desc: '打开麦克风，声音实时传到电脑播放端',
    iconName: 'mic',
    className: 'talk-card talk-card-phone',
    children: [
      pttBtn,
      level,
      h('div', { class: 'talk-meta-row' }, timerText, framesText),
      busyText,
      h('p', { class: 'talk-note', text: '说话时手机靠近嘴边、保持屏幕常亮；电脑播放端要处于「已连接」状态。' }),
    ],
  });
}

/* ------------------------------------------------------------------ 帮助 */

function helpCard() {
  return card({
    title: '怎么用',
    iconName: 'info',
    className: 'talk-help',
    children: [
      h('ol', { class: 'talk-steps' },
        h('li', {}, h('strong', { text: '电脑上' }), h('span', { text: '：打开「喊话」页 → 点「打开电脑播放端」→ 在新窗口点「开始接收声音」→ 把窗口最小化。' })),
        h('li', {}, h('strong', { text: '手机上' }), h('span', { text: '：用 https 地址打开「喊话」页（首次提示证书时点「高级 → 继续前往」）→ 点「开始说话」。' })),
        h('li', {}, h('strong', { text: '说话时' }), h('span', { text: '：手机麦克风图标亮起、电平条跳动，电脑那边就会实时出声；说完点「停止说话」释放麦克风。' })),
        h('li', {}, h('strong', { text: '注意' }), h('span', { text: '：同一时间只允许一台手机说话；声音走的是服务器电脑的声卡，不是小爱音箱。' })),
      ),
    ],
  });
}

/* --------------------------------------------------------------- 状态刷新 */

function startPolling() {
  if (state.pollTimer) return;
  refreshStatus();
  state.pollTimer = setInterval(() => refreshStatus(), 3000);
}

async function refreshStatus({ manual = false } = {}) {
  try {
    const status = await api.talkStatus();
    state.status = status;
    if (manual) toast('状态已刷新', { type: 'success', timeout: 1400 });
    paintStatus();
    // 首次拿到状态后重渲染一次，让「HTTPS 地址」提示显示正确的地址
    if (!state.statusLoaded) {
      state.statusLoaded = true;
      state.ui.rerender?.();
    }
  } catch {
    /* 离线时静默 */
  }
}

function paintStatus() {
  const status = state.status;
  const ui = state.ui;
  if (!status) {
    return;
  }
  const listeners = Number(status.listeners) || 0;
  if (ui.listenerBadge?.isConnected) {
    const tone = listeners > 0 ? 'ok' : 'warn';
    const next = badge(`播放端 ${listeners} 台`, tone, 'speaker');
    ui.listenerBadge.replaceWith(next);
    ui.listenerBadge = next;
  }
  if (ui.httpsText) {
    ui.httpsText.textContent = status.httpsReady ? `已启用（${status.httpsPort} 端口）` : '未启用（手机需 HTTPS）';
    ui.httpsText.classList.toggle('is-ok', Boolean(status.httpsReady));
    ui.httpsText.classList.toggle('is-warn', !status.httpsReady);
  }
  if (ui.playersText) {
    ui.playersText.textContent = listeners > 0 ? `${listeners} 台在线` : '0 台（还没打开播放端）';
    ui.playersText.classList.toggle('is-ok', listeners > 0);
    ui.playersText.classList.toggle('is-warn', listeners === 0);
  }
  if (ui.busyText) {
    if (status.talker && !state.talking) {
      ui.busyText.textContent = `另一台设备正在说话（${status.talker.name || '未知设备'}），请稍后再试。`;
      ui.busyText.classList.add('is-warn');
    } else {
      ui.busyText.textContent = '同一时间只允许一台手机说话。';
      ui.busyText.classList.remove('is-warn');
    }
  }
  if (ui.pttBtn) ui.pttBtn.classList.toggle('is-disabled', Boolean(status.talker && !state.talking));
}

/* ------------------------------------------------------------- 说话控制 */

async function toggleTalking(ctx) {
  if (state.talking) {
    stopTalking();
    return;
  }
  await startTalking(ctx);
}

async function startTalking(ctx) {
  if (!canUseMicrophone()) {
    toast('当前不是 HTTPS 地址，手机无法使用麦克风', {
      type: 'warn',
      detail: '请按页面顶部提示，改用 https://…:8443 打开',
      timeout: 6000,
    });
    return;
  }
  if (state.status?.talker && state.status.talker.clientId !== getClientId()) {
    toast('已有其他设备在说话，请稍后再试', { type: 'warn' });
    return;
  }
  const ui = state.ui;
  setBusy(ui.pttBtn, true);
  try {
    const socket = new TalkSocket({
      role: 'talk',
      name: '手机麦克风',
      clientId: getClientId(),
      onStatus: (status) => {
        state.status = status;
        paintStatus();
      },
      onError: (message) => {
        if (message) toast(message, { type: 'warn', timeout: 4000 });
      },
      onClose: () => {
        if (state.talking) {
          stopTalking({ silent: true });
          toast('与服务器的连接断开，已停止说话', { type: 'error' });
        }
      },
    });
    socket.connect();
    state.socket = socket;
    state.frames = 0;
    const mic = await startMicCapture({
      onChunk: (buffer) => {
        state.frames += 1;
        state.socket?.sendAudio(buffer);
      },
      onLevel: (peak) => {
        state.targetLevel = Math.max(state.targetLevel, peak);
      },
    });
    state.mic = mic;
    state.talking = true;
    state.startedAt = Date.now();
    state.socket.send({ type: 'start' });
    startLevelLoop();
    startTimer();
    await requestWakeLock();
    paint();
    if (!state.status || !state.status.listeners) {
      toast('还没有电脑播放端在线', {
        type: 'warn',
        detail: '请先在这台电脑上打开「电脑播放端」并点「开始接收声音」',
        timeout: 6000,
      });
    } else {
      toast('开始说话：声音会从电脑播放端出来', { type: 'success' });
    }
  } catch (error) {
    try {
      state.socket?.close();
    } catch {
      /* 忽略 */
    }
    state.socket = null;
    try {
      state.mic?.stop();
    } catch {
      /* 忽略 */
    }
    state.mic = null;
    state.talking = false;
    paint();
    const message = error?.name === 'NotAllowedError'
      ? '麦克风权限被拒绝：点浏览器地址栏左侧的图标，允许本站使用麦克风后重试'
      : error?.name === 'NotFoundError'
        ? '没有检测到麦克风设备'
        : (error?.message || '无法开始说话');
    toast(message, { type: 'error', timeout: 7000 });
  } finally {
    if (ui.pttBtn) setBusy(ui.pttBtn, false);
  }
}

function stopTalking({ silent = false } = {}) {
  const wasTalking = state.talking;
  state.talking = false;
  try {
    state.socket?.send({ type: 'stop' });
  } catch {
    /* 忽略 */
  }
  try {
    state.socket?.close();
  } catch {
    /* 忽略 */
  }
  state.socket = null;
  try {
    state.mic?.stop();
  } catch {
    /* 忽略 */
  }
  state.mic = null;
  state.startedAt = 0;
  stopLevelLoop();
  stopTimer();
  releaseWakeLock();
  paint();
  if (wasTalking && !silent) toast('已停止说话', { type: 'info', timeout: 1600 });
}

/* ------------------------------------------------------- 电平 / 计时 / 常亮 */

function startLevelLoop() {
  stopLevelLoop();
  const loop = () => {
    state.level += (state.targetLevel - state.level) * 0.4;
    if (state.targetLevel < state.level) state.level *= 0.85;
    state.targetLevel *= 0.86;
    paintLevel();
    state.raf = requestAnimationFrame(loop);
  };
  state.raf = requestAnimationFrame(loop);
}

function stopLevelLoop() {
  if (state.raf) cancelAnimationFrame(state.raf);
  state.raf = 0;
  state.level = 0;
  state.targetLevel = 0;
  paintLevel();
}

function paintLevel() {
  const bars = state.ui.levelBars;
  if (!bars) return;
  const lit = Math.round(state.level * bars.length);
  for (let i = 0; i < bars.length; i += 1) {
    const active = i < lit;
    bars[i].classList.toggle('is-lit', active);
    bars[i].style.height = `${active ? 30 + Math.min(66, i * 4) : 12}%`;
  }
}

function startTimer() {
  stopTimer();
  const tick = () => {
    const ui = state.ui;
    if (!ui.timerText) return;
    const elapsed = state.startedAt ? Math.floor((Date.now() - state.startedAt) / 1000) : 0;
    const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
    const ss = String(elapsed % 60).padStart(2, '0');
    ui.timerText.textContent = `${mm}:${ss}`;
    if (ui.framesText) {
      ui.framesText.textContent = state.talking
        ? `已发送 ${state.frames} 帧${state.socket?.connected === false ? ' · 连接中…' : ''}`
        : '就绪';
    }
  };
  tick();
  state.timer = setInterval(tick, 500);
}

function stopTimer() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  if (state.ui.timerText) state.ui.timerText.textContent = '--:--';
  if (state.ui.framesText) state.ui.framesText.textContent = '就绪';
}

async function requestWakeLock() {
  try {
    state.wakeLock = (await navigator.wakeLock?.request('screen')) || null;
  } catch {
    state.wakeLock = null;
  }
}

function releaseWakeLock() {
  try {
    state.wakeLock?.release?.();
  } catch {
    /* 忽略 */
  }
  state.wakeLock = null;
}

/* --------------------------------------------------------------- 页面状态 */

function paint() {
  const ui = state.ui;
  if (!ui.pttBtn) return;
  const talking = state.talking;
  ui.pttBtn.classList.toggle('is-live', talking);
  const textEl = ui.pttBtn.querySelector('.talk-ptt-text');
  const subEl = ui.pttBtn.querySelector('.talk-ptt-sub');
  if (textEl) textEl.textContent = talking ? '停止说话' : '开始说话';
  if (subEl) subEl.textContent = talking ? '正在把声音发到电脑播放端…' : '点一下开始，说完再点一下停止';
  if (ui.pttBtn) ui.pttBtn.setAttribute('aria-pressed', talking ? 'true' : 'false');
  if (!talking) stopTimer();
}

/* ------------------------------------------------------------ 页面卸载清理 */

function bindCleanup() {
  if (state.cleanupBound) return;
  state.cleanupBound = true;
  const onLeave = () => {
    if (location.hash.startsWith('#/talk')) return;
    cleanup();
  };
  window.addEventListener('hashchange', onLeave);
  window.addEventListener('pagehide', cleanup);
}

function cleanup() {
  stopTalking({ silent: true });
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}
