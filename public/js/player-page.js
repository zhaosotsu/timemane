/**
 * 电脑播放端页面：接收手机麦克风音频并用本机声卡播放
 * 独立小窗口运行（由「喊话」页打开），关掉窗口即停止接收。
 */
import { TalkSocket, createPlayer, playTestTone } from './talk-client.js';
import { getClientId } from './presence.js';

const VOLUME_KEY = 'timemane-talk-volume';
const BAR_COUNT = 20;

const els = {
  connDot: document.getElementById('conn-dot'),
  connText: document.getElementById('conn-text'),
  nowText: document.getElementById('now-text'),
  level: document.getElementById('level'),
  toggle: document.getElementById('toggle-btn'),
  volume: document.getElementById('volume'),
  volumeLabel: document.getElementById('volume-label'),
  err: document.getElementById('err-text'),
  rxText: document.getElementById('rx-text'),
  testBtn: document.getElementById('test-tone-btn'),
  testHint: document.getElementById('test-hint'),
};

const bars = [];
for (let i = 0; i < BAR_COUNT; i += 1) {
  const bar = document.createElement('span');
  els.level.appendChild(bar);
  bars.push(bar);
}

let socket = null;
let started = false;
let lastPresence = null;
let levelRaf = 0;
let displayedLevel = 0;
let targetLevel = 0;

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

function setConnection(ok, text, tone = '') {
  els.connDot.classList.toggle('ok', ok);
  els.connDot.classList.toggle('warn', !ok && Boolean(tone));
  els.connText.textContent = text;
}

function showError(message) {
  els.err.hidden = !message;
  els.err.textContent = message || '';
}

function renderNow() {
  const talker = lastPresence?.talker;
  if (!started) {
    els.nowText.textContent = talker?.speaking
      ? `手机正在说话（${talker.name}）— 点下方按钮开始接收`
      : '等待手机开始说话';
    return;
  }
  if (talker?.speaking) {
    els.nowText.textContent = `正在接收：${talker.name}`;
    els.connDot.classList.add('live');
    els.connDot.classList.remove('ok');
  } else {
    els.nowText.textContent = talker ? `${talker.name} 已连接，等待开口` : '已就绪，等待手机说话';
    els.connDot.classList.remove('live');
    els.connDot.classList.add('ok');
  }
}

function applyVolume(value) {
  const volume = Math.max(0, Math.min(100, Math.round(Number(value))));
  els.volume.value = String(volume);
  els.volumeLabel.textContent = `${volume}%`;
  player.setVolume(volume / 100);
  try {
    localStorage.setItem(VOLUME_KEY, String(volume));
  } catch {
    /* 忽略存储异常 */
  }
}

const player = createPlayer({
  onLevel: (peak) => {
    targetLevel = Math.max(targetLevel, peak);
  },
  onState: (state) => {
    started = state === 'running';
    els.toggle.textContent = started ? '停止接收' : '开始接收声音';
    els.toggle.classList.toggle('btn-danger', started);
    els.toggle.classList.toggle('btn-primary', !started);
    renderNow();
  },
});

// 诊断：已接收帧数（显示在窗口底部，方便判断是「没收到音频」还是「收到了但电脑没出声」）
let dataFrames = 0;
let dataBytes = 0;
window.__tmPlayerDebug = () => ({
  started,
  connected: Boolean(socket?.connected),
  dataFrames,
  dataBytes,
  ...player.debug,
});
setInterval(() => {
  if (!els.rxText) return;
  const info = player.debug;
  els.rxText.textContent = started
    ? `已接收 ${dataFrames} 帧 · 音频输出 ${info.contextState}（${info.sampleRate}Hz）`
    : `未开始接收 · 音频输出 ${info.contextState}`;
}, 1000);

function ensureSocket() {
  if (socket) return;
  socket = new TalkSocket({
    role: 'play',
    name: '电脑播放端',
    clientId: getClientId(),
    onOpen: () => {
      setConnection(true, '已连接服务器');
      showError('');
    },
    onStatus: (status) => {
      lastPresence = status;
      setConnection(true, `已连接服务器 · 播放端 ${status.listeners} 台`);
      renderNow();
    },
    onError: (message) => {
      showError(message);
    },
    onAudio: (buffer) => {
      dataFrames += 1;
      dataBytes += buffer?.byteLength || 0;
      player.push(buffer);
    },
    onClose: () => {
      setConnection(false, '连接断开，正在重连…', 'warn');
      renderNow();
    },
  });
  socket.connect();
}

els.toggle.addEventListener('click', async () => {
  if (!started) {
    try {
      ensureSocket();
      await player.start();
      try {
        await navigator.wakeLock?.request('screen');
      } catch {
        /* 忽略唤醒锁失败 */
      }
      showError('');
      els.volume.focus?.();
    } catch (error) {
      showError(error?.message || '无法开始播放');
    }
  } else {
    player.stop();
  }
});

els.volume.addEventListener('input', () => {
  applyVolume(els.volume.value);
});

// 测试电脑发声：用来区分「音频没到播放端」还是「电脑/功放没出声」
els.testBtn?.addEventListener('click', async () => {
  try {
    await playTestTone({ durationMs: 900, volume: 0.28 });
    els.testHint.hidden = false;
    els.testHint.textContent = '已播放测试音：听到「叮」说明电脑声卡和音量正常；听不到请检查系统音量、输出设备、功放电源。';
  } catch (error) {
    els.testHint.hidden = false;
    els.testHint.textContent = `测试音播放失败：${error?.message || error}`;
  }
});

let savedVolume = 100;
try {
  savedVolume = Number(localStorage.getItem(VOLUME_KEY) ?? 100);
} catch {
  savedVolume = 100;
}
if (!Number.isFinite(savedVolume)) savedVolume = 100;
applyVolume(savedVolume);

ensureSocket();
levelTick();
window.addEventListener('pagehide', () => {
  cancelAnimationFrame(levelRaf);
  try {
    player.stop();
  } catch {
    /* 忽略 */
  }
  socket?.close();
});
