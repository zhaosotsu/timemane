/**
 * 实时喊话客户端库
 * - TalkSocket：/ws/talk 连接（自动重连、presence 状态回调、二进制音频收发）
 * - startMicCapture：手机麦克风 → 16kHz/16bit 单声道 PCM（30ms 一帧，AudioWorklet，旧浏览器回退 ScriptProcessor）
 * - createPlayer：电脑播放端，用 WebAudio 把收到的 PCM 帧平滑排程播放
 *
 * 音频格式约定：单声道、16kHz、Int16 小端，30ms/帧（480 采样，960 字节）。
 */

import { token } from './api.js';

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_MS = 30;

/* ------------------------------------------------------------------ 连接 */

/**
 * @typedef {object} TalkStatus
 * @property {{name:string, clientId:string, speaking:boolean, since:number}|null} talker
 * @property {number} listeners
 */

export class TalkSocket {
  /**
   * @param {{
   *   role: 'talk'|'play',
   *   name?: string,
   *   clientId?: string,
   *   onStatus?: (status: TalkStatus) => void,
   *   onMessage?: (message: object) => void,
   *   onAudio?: (buffer: ArrayBuffer) => void,
   *   onOpen?: ()=>void,
   *   onClose?: ()=>void,
   *   onError?: (message: string)=>void,
   * }} options
   */
  constructor(options = {}) {
    this.options = options;
    // 四种角色：talk（手机麦克风）/ play（电脑接收端音频）/ camera（手机摄像头）/ view（电脑接收端画面）
    const roles = ['talk', 'play', 'camera', 'view'];
    this.role = roles.includes(options.role) ? options.role : 'talk';
    this.name = String(options.name || '').slice(0, 20);
    this.clientId = String(options.clientId || '');
    this.ws = null;
    this.closedByUser = false;
    this.reconnectTimer = null;
    this.retry = 0;
    this.lastStatus = null;
  }

  get url() {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams();
    params.set('role', this.role);
    if (this.name) params.set('name', this.name);
    if (this.clientId) params.set('clientId', this.clientId);
    const currentToken = token.get();
    if (currentToken) params.set('token', currentToken);
    return `${scheme}//${location.host}/ws/talk?${params.toString()}`;
  }

  connect() {
    if (this.closedByUser) return this;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return this;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (error) {
      this.#handleDisconnect(error?.message || '无法建立连接');
      return this;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.retry = 0;
      this.options.onOpen?.();
    });
    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        let message = null;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message?.type === 'presence') {
          this.lastStatus = message.status;
          this.options.onStatus?.(message.status);
          return;
        }
        if (message?.type === 'welcome') {
          this.lastStatus = message.status;
          this.options.onStatus?.(message.status);
        }
        if (message?.type === 'error') {
          this.options.onError?.(message.message || '实时喊话服务返回错误');
        }
        this.options.onMessage?.(message);
        return;
      }
      this.options.onAudio?.(event.data);
    });
    ws.addEventListener('close', () => {
      this.ws = null;
      this.options.onClose?.();
      if (!this.closedByUser) this.#handleDisconnect('连接已断开，正在重连…');
    });
    ws.addEventListener('error', () => {
      /* 统一由 close 事件处理重连 */
    });
    return this;
  }

  #handleDisconnect(message) {
    this.options.onError?.(message);
    if (this.closedByUser || this.reconnectTimer) return;
    const delay = Math.min(5000, 800 * (this.retry + 1));
    this.retry += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** 发送控制消息（start / stop / name / ping） */
  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** 发送一帧 PCM（ArrayBuffer） */
  sendAudio(buffer) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(buffer);
      return true;
    } catch {
      return false;
    }
  }

  /** 主动断开（不再自动重连） */
  close() {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'bye');
      } catch {
        /* 忽略 */
      }
      this.ws = null;
    }
  }

  get connected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }
}

/* ---------------------------------------------------------- 麦克风采集 */

const WORKLET_CODE = `
class TimeManePcmSender extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.chunkSamples = opts.chunkSamples || 480;
    this.buffer = new Int16Array(this.chunkSamples);
    this.offset = 0;
    this.peak = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i += 1) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      this.buffer[this.offset] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      this.offset += 1;
      const abs = Math.abs(sample);
      if (abs > this.peak) this.peak = abs;
      if (this.offset >= this.chunkSamples) {
        this.port.postMessage({ pcm: this.buffer.slice(), peak: this.peak });
        this.offset = 0;
        this.peak = 0;
      }
    }
    return true;
  }
}
registerProcessor('timemane-pcm-sender', TimeManePcmSender);
`;

/**
 * 开始采集麦克风
 * @param {{onChunk:(arrayBuffer:ArrayBuffer, pcm:Int16Array)=>void, onLevel?:(peak:number)=>void}} options
 * @returns {Promise<{sampleRate:number, stop:Function, setMuted:(muted:boolean)=>void}>}
 */
export async function startMicCapture({ onChunk, onLevel } = {}) {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    throw new Error('当前浏览器不支持网页麦克风，请用手机 Chrome / 电脑 Chrome 或 Edge 打开');
  }
  if (!window.isSecureContext) {
    throw new Error('手机麦克风只能在 HTTPS 地址下使用，请改用 https://<电脑IP>:8443 打开');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
    video: false,
  });

  let ctx;
  try {
    ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE, latencyHint: 'interactive' });
  } catch {
    ctx = new AudioContext();
  }
  await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const chunkSamples = Math.max(1, Math.round(ctx.sampleRate * (CHUNK_MS / 1000)));
  const disconnecters = [];
  let muted = false;

  if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
    const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(ctx, 'timemane-pcm-sender', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      processorOptions: { chunkSamples },
    });
    node.port.onmessage = (event) => {
      const { pcm, peak } = event.data || {};
      if (!pcm) return;
      if (muted) {
        pcm.fill(0);
        onLevel?.(0);
      } else {
        onLevel?.(Math.min(1, peak * 3));
      }
      onChunk?.(pcm.buffer, pcm);
    };
    source.connect(node);
    // 接到 destination 保持音频图运行（worklet 输出静音，不会回放）
    node.connect(ctx.destination);
    disconnecters.push(() => {
      try {
        node.port.onmessage = null;
        node.disconnect();
      } catch {
        /* 忽略 */
      }
    });
  } else {
    // 旧浏览器兜底：ScriptProcessor（已废弃但可用）
    const processor = ctx.createScriptProcessor(1024, 1, 1);
    const buffer = new Int16Array(chunkSamples);
    let offset = 0;
    processor.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      let peak = 0;
      for (let i = 0; i < input.length; i += 1) {
        const sample = muted ? 0 : input[i];
        buffer[offset] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        offset += 1;
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
        if (offset >= chunkSamples) {
          onLevel?.(Math.min(1, peak * 3));
          onChunk?.(buffer.slice().buffer, buffer.slice());
          offset = 0;
          peak = 0;
        }
      }
    };
    source.connect(processor);
    processor.connect(ctx.destination);
    disconnecters.push(() => {
      try {
        processor.disconnect();
      } catch {
        /* 忽略 */
      }
    });
  }

  return {
    sampleRate: ctx.sampleRate,
    stop() {
      for (const dispose of disconnecters) dispose();
      try {
        stream.getTracks().forEach((track) => track.stop());
      } catch {
        /* 忽略 */
      }
      try {
        ctx.close();
      } catch {
        /* 忽略 */
      }
    },
    setMuted(value) {
      muted = Boolean(value);
    },
  };
}

/* ------------------------------------------------------------ 播放端 */

/**
 * 创建播放端（电脑端）
 * @param {{onLevel?:(peak:number)=>void, onState?:(state:'running'|'stopped')=>void}} [options]
 */
export function createPlayer({ onLevel, onState } = {}) {
  let ctx = null;
  let gain = null;
  let nextTime = 0;
  let running = false;
  let lastPacketAt = 0;
  let playedMs = 0;
  let volumeLevel = 1;

  function ensureContext() {
    if (ctx) return ctx;
    try {
      ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE, latencyHint: 'interactive' });
    } catch {
      ctx = new AudioContext();
    }
    gain = ctx.createGain();
    gain.gain.value = volumeLevel;
    gain.connect(ctx.destination);
    return ctx;
  }

  /** 用户手势后调用：解锁音频并开始接收；返回是否真的能出声（自动播放策略可能拦截） */
  async function start() {
    ensureContext();
    try {
      const resume = ctx.resume();
      // 某些浏览器在未获得用户手势时 resume() 会一直 pending：最多等 300ms 再按状态判断
      await Promise.race([resume, new Promise((resolve) => setTimeout(resolve, 300))]);
    } catch {
      /* 忽略 resume 失败，下面按 state 判断 */
    }
    running = true;
    nextTime = 0;
    const ready = ctx.state === 'running';
    onState?.(ready ? 'running' : 'blocked');
    return ready;
  }

  function stop() {
    running = false;
    nextTime = 0;
    onState?.('stopped');
  }

  /** 收到一帧 PCM */
  function push(arrayBuffer) {
    if (!running || !ctx) return;
    // 还没解锁成功（自动播放被拦截）时丢弃，避免恢复后一堆旧帧同时炸出来
    if (ctx.state !== 'running') return;
    const pcm = new Int16Array(arrayBuffer);
    if (!pcm.length) return;
    const audioBuffer = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
    const data = audioBuffer.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 1) {
      const value = pcm[i] / 32768;
      data[i] = value;
      const abs = Math.abs(value);
      if (abs > peak) peak = abs;
    }
    const now = ctx.currentTime;
    const jitter = 0.12;
    if (!nextTime || nextTime < now - 0.03) nextTime = now + jitter;
    if (nextTime > now + 0.8) nextTime = now + jitter;
    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(gain);
    source.start(nextTime);
    nextTime += audioBuffer.duration;
    playedMs += audioBuffer.duration * 1000;
    lastPacketAt = now;
    onLevel?.(Math.min(1, peak * 3));
  }

  return {
    start,
    stop,
    push,
    setVolume(value) {
      volumeLevel = Math.max(0, Math.min(1, Number(value)));
      if (!gain) return;
      gain.gain.value = volumeLevel;
    },
    get running() {
      return running;
    },
    /** 是否真的能出声（AudioContext 已处于 running） */
    get ready() {
      return Boolean(ctx && ctx.state === 'running');
    },
    get lastPacketAt() {
      return lastPacketAt;
    },
    /** 诊断用：AudioContext 状态与采样率（手机端 16k 采样，播放端需一致） */
    get debug() {
      return {
        running,
        contextState: ctx ? ctx.state : 'none',
        sampleRate: ctx ? ctx.sampleRate : 0,
        nextTime,
        lastPacketAt,
        playedMs: Math.round(playedMs),
      };
    },
  };
}

/** 当前页面是否可以用麦克风（HTTPS 或 localhost） */
export function canUseMicrophone() {
  return Boolean(window.isSecureContext);
}

/**
 * 播放一段测试音（用于确认电脑声卡/音量/输出设备是否正常）
 * 必须在用户手势（点击）里调用
 */
export async function playTestTone({ durationMs = 900, volume = 0.28 } = {}) {
  const ctx = new AudioContext();
  try {
    await ctx.resume();
  } catch {
    /* 忽略自动播放限制，下面仍尝试播放 */
  }
  const gain = ctx.createGain();
  const now = ctx.currentTime;
  const duration = Math.max(0.2, Number(durationMs) / 1000);
  const level = Math.max(0, Math.min(1, Number(volume)));
  gain.gain.setValueAtTime(0, now);
  gain.gain.linearRampToValueAtTime(level, now + 0.02);
  gain.gain.setValueAtTime(level, now + duration - 0.08);
  gain.gain.linearRampToValueAtTime(0, now + duration);
  gain.connect(ctx.destination);
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(660, now);
  osc.frequency.setValueAtTime(880, now + duration * 0.45);
  osc.connect(gain);
  osc.start(now);
  osc.stop(now + duration);
  osc.addEventListener('ended', () => {
    try {
      ctx.close();
    } catch {
      /* 忽略 */
    }
  });
  return true;
}

export const TALK_AUDIO_FORMAT = { sampleRate: TARGET_SAMPLE_RATE, channels: 1, chunkMs: CHUNK_MS };
