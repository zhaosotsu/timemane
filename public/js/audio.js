/**
 * 浏览器本地试听（不经过音箱、不受静音/模拟模式影响）
 * 试听状态通过 document 事件广播，供各页面按钮同步 loading/播放图标。
 */

import { bellAudioUrl } from './model.js';

let audio = null;
let current = null;

function ensureAudio() {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = 'auto';
  audio.addEventListener('ended', () => {
    finish(false);
  });
  audio.addEventListener('error', () => {
    finish(true);
  });
  return audio;
}

function dispatch() {
  document.dispatchEvent(new CustomEvent('tm-audio', {
    detail: {
      playing: Boolean(current && audio && !audio.paused),
      bellId: current ? current.bellId : null,
      name: current ? current.name : '',
    },
  }));
}

function finish(errored = false) {
  const finished = current;
  current = null;
  if (audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  if (finished) {
    dispatch();
    if (errored) {
      document.dispatchEvent(new CustomEvent('tm-audio-error', {
        detail: { bellId: finished.bellId, name: finished.name },
      }));
    }
  }
}

/**
 * 试听铃声
 * @param {object} bell state.bells 中的铃声对象
 * @param {{preferMp3?:boolean, volume?:number|null}} options
 * @returns {Promise<boolean>} 是否成功开始播放
 */
export async function auditionBell(bell, { preferMp3 = true, volume = null } = {}) {
  const url = bellAudioUrl(bell, preferMp3);
  if (!url) {
    throw new Error('该铃声没有可播放的音频文件');
  }
  // 点击正在试听的铃声 => 停止
  if (current && current.bellId === bell.id && audio && !audio.paused) {
    stopAudition();
    return false;
  }
  stopAudition();
  const el = ensureAudio();
  // 按传入音量试听（0–100），留空则使用浏览器默认音量
  const level = volume === null || volume === undefined
    ? null
    : Math.max(0, Math.min(100, Math.round(Number(volume)))) / 100;
  el.volume = level === null ? 1 : level;
  current = { bellId: bell.id, name: bell.name, url, volume: level };
  el.src = url;
  try {
    await el.play();
  } catch {
    finish(true);
    throw new Error('浏览器无法播放该音频，请检查文件格式（建议 mp3/wav）');
  }
  dispatch();
  return true;
}

/** 停止试听 */
export function stopAudition() {
  if (!audio) return;
  if (current || !audio.paused) {
    const name = current?.name || '';
    const bellId = current?.bellId || null;
    current = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    document.dispatchEvent(new CustomEvent('tm-audio', { detail: { playing: false, bellId, name } }));
  }
}

/** 当前是否正在试听 */
export function isAuditionPlaying() {
  return Boolean(current && audio && !audio.paused);
}

export function currentAuditionBellId() {
  return current ? current.bellId : null;
}
