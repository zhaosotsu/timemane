/**
 * 电脑接收端页面
 * - 打开即自动连接服务器并自动开声（被浏览器自动播放策略拦住时给一次点击引导）
 * - 手机喊话：直接从本机扬声器播放
 * - 手机摄像头直播：自动全屏播放画面 + 声音
 * - 常驻运行：由 tools/receiver-autostart.bat 装成开机自启，窗口可最小化
 */
import { createReceiver } from './receiver.js';
import { playTestTone } from './talk-client.js';

const params = new URLSearchParams(location.search);
const AUTO_START = params.get('auto') !== '0';
const BAR_COUNT = 18;

const els = {
  connDot: document.getElementById('conn-dot'),
  connText: document.getElementById('conn-text'),
  nowText: document.getElementById('now-text'),
  level: document.getElementById('level'),
  liveLine: document.getElementById('live-line'),
  rxText: document.getElementById('rx-text'),
  lockBanner: document.getElementById('lock-banner'),
  unlockBtn: document.getElementById('unlock-btn'),
  testBtn: document.getElementById('test-btn'),
  fsBtn: document.getElementById('fs-btn'),
  volume: document.getElementById('volume'),
  volumeLabel: document.getElementById('volume-label'),
  hint: document.getElementById('hint'),
  err: document.getElementById('err-text'),
};

const bars = [];
for (let i = 0; i < BAR_COUNT; i += 1) {
  const bar = document.createElement('span');
  els.level.appendChild(bar);
  bars.push(bar);
}

let receiver = null;
let displayedLevel = 0;
let targetLevel = 0;
let levelRaf = 0;
let errorTimer = 0;

function paintLevel() {
  const lit = Math.round(displayedLevel * BAR_COUNT);
  for (let i = 0; i < bars.length; i += 1) {
    const active = i < lit;
    bars[i].classList.toggle('is-lit', active);
    bars[i].style.height = `${active ? 26 + Math.min(70, i * 4) : 10}%`;
  }
}

function levelTick() {
  displayedLevel += (targetLevel - displayedLevel) * 0.35;
  if (targetLevel < displayedLevel) displayedLevel *= 0.86;
  paintLevel();
  targetLevel *= 0.82;
  levelRaf = requestAnimationFrame(levelTick);
}

function showError(message) {
  if (!message) return;
  els.err.hidden = false;
  els.err.textContent = message;
  if (errorTimer) clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    els.err.hidden = true;
    els.err.textContent = '';
  }, 8000);
}

function setConnection(tone, text) {
  els.connDot.classList.toggle('ok', tone === 'ok');
  els.connDot.classList.toggle('live', tone === 'live');
  els.connDot.classList.toggle('warn', tone === 'warn');
  els.connText.textContent = text;
}

function paint() {
  if (!receiver) return;
  const state = receiver.state();
  const speaking = Boolean(state.talker?.speaking);
  const livePlaying = Boolean(state.livePlaying);

  setConnection(
    livePlaying || speaking ? 'live' : (state.playConnected ? 'ok' : 'warn'),
    state.playConnected ? '已连接服务器' : '正在连接服务器…',
  );

  if (livePlaying) {
    els.nowText.textContent = `正在播放摄像头直播${state.live?.name ? `：${state.live.name}` : ''}`;
  } else if (speaking) {
    els.nowText.textContent = `正在接收：${state.talker?.name || '手机麦克风'}`;
  } else if (state.playConnected) {
    els.nowText.textContent = '已就绪，等待手机说话';
  } else {
    els.nowText.textContent = '正在连接服务器…';
  }

  if (livePlaying) {
    els.liveLine.textContent = '摄像头直播：正在全屏播放';
  } else if (state.live) {
    els.liveLine.textContent = '摄像头直播：正在连接画面…';
  } else if (state.cameraOnline) {
    els.liveLine.textContent = '摄像头直播：手机已连接（未开播）';
  } else {
    els.liveLine.textContent = '摄像头直播：未开始';
  }

  els.rxText.textContent = `已接收 ${state.talkFrames ?? 0} 帧 · 接收端 ${state.listeners ?? 0} 台`;
  els.lockBanner.hidden = Boolean(state.audioReady);
  els.level.classList.toggle('is-live', livePlaying || speaking);

  const volume = receiver.getVolume();
  if (String(els.volume.value) !== String(volume)) els.volume.value = String(volume);
  els.volumeLabel.textContent = `${volume}%`;
}

receiver = createReceiver({
  autoStart: AUTO_START,
  onStatus: () => paint(),
  onState: () => paint(),
  onLevel: (level) => {
    targetLevel = Math.max(targetLevel, level);
  },
  onError: (message) => showError(message),
});

/* ------------------------------------------------------------------ 交互 */

els.unlockBtn?.addEventListener('click', async () => {
  const ok = await receiver.unlock();
  if (ok) {
    els.lockBanner.hidden = true;
    els.hint.textContent = '声音已开启：之后手机喊话和摄像头直播都会自动播放。窗口可以最小化，不要关闭。';
  } else {
    showError('仍然无法自动播放：请检查浏览器是否把本站设为静音，或换用 Chrome / Edge 打开接收端。');
  }
  paint();
});

els.testBtn?.addEventListener('click', async () => {
  try {
    await playTestTone({ durationMs: 900, volume: 0.28 });
    els.hint.textContent = '已播放测试音：听到「叮」说明电脑声卡和音量正常；听不到请检查系统音量、输出设备、功放电源。';
  } catch (error) {
    showError(`测试音播放失败：${error?.message || error}`);
  }
});

els.fsBtn?.addEventListener('click', async () => {
  const ok = await receiver.requestFullscreen();
  if (!ok) showError('当前浏览器不允许进入全屏：请按 F11，或把接收端窗口最大化。');
});

els.volume?.addEventListener('input', () => {
  receiver.setVolume(Number(els.volume.value));
  paint();
});

/* -------------------------------------------------------------- 诊断钩子 */

window.__tmReceiverState = () => receiver.debug();
window.__tmReceiverUnlock = () => receiver.unlock();
window.__tmReceiverLive = () => receiver.state().live;

/* -------------------------------------------------------------- 启动/清理 */

setConnection('warn', '正在连接服务器…');
paint();
levelTick();

window.addEventListener('pagehide', () => {
  cancelAnimationFrame(levelRaf);
  if (errorTimer) clearTimeout(errorTimer);
  try {
    receiver?.destroy();
  } catch {
    /* 忽略 */
  }
});
