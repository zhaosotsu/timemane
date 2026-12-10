/**
 * 内置铃声构建脚本
 * 用程序合成学校铃声（无外部素材/版权风险），输出：
 *   assets/bells/<id>.wav   16bit PCM 单声道 22050Hz
 *   assets/bells/<id>.mp3   ffmpeg 转码（若系统有 ffmpeg）
 *   assets/bells/manifest.json
 *
 * 运行：node tools/build-bells.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ASSETS_BELLS_DIR, BUILTIN_BELLS, ROOT_DIR } from '../src/core/catalog.js';

const SAMPLE_RATE = 22050;
const PEAK = 0.86;

/* ------------------------------------------------------------------ */
/* 合成基础                                                            */
/* ------------------------------------------------------------------ */

const TAU = Math.PI * 2;

/** 指数衰减钟声：在一个缓冲里叠加一声「叮」 */
function addChime(buf, startSec, freq, { tail = 2.4, gain = 1 } = {}) {
  const sr = SAMPLE_RATE;
  const start = Math.floor(startSec * sr);
  const len = Math.floor(tail * sr);
  const partials = [
    [1, 1.0, 3.4],
    [2.01, 0.42, 4.6],
    [3.02, 0.2, 6.2],
    [4.08, 0.1, 8.0],
    [5.43, 0.05, 10.0],
  ];
  for (let i = 0; i < len; i += 1) {
    const idx = start + i;
    if (idx >= buf.length) break;
    const t = i / sr;
    const attack = 1 - Math.exp(-t / 0.0035);
    const body = Math.exp((-t * 3.2) / tail) * attack;
    if (body < 1e-4) continue;
    let s = 0;
    for (const [ratio, amp, decay] of partials) {
      s += amp * Math.sin(TAU * freq * ratio * t) * Math.exp((-t * decay) / tail);
    }
    // 一点点失谐，让声音更「钟」
    s += 0.18 * Math.sin(TAU * freq * 1.0015 * t + 0.7) * Math.exp((-t * 3.4) / tail);
    buf[idx] += s * body * gain * 0.22;
  }
}

/** 短提示音 */
function addBeep(buf, startSec, freq, durSec = 0.16, gain = 1) {
  const sr = SAMPLE_RATE;
  const start = Math.floor(startSec * sr);
  const len = Math.floor(durSec * sr);
  for (let i = 0; i < len; i += 1) {
    const idx = start + i;
    if (idx >= buf.length) break;
    const t = i / sr;
    const attack = Math.min(1, t / 0.008);
    const release = Math.min(1, (durSec - t) / 0.03);
    const env = Math.max(0, Math.min(attack, release));
    let s = Math.sin(TAU * freq * t) + 0.16 * Math.sin(TAU * freq * 2 * t);
    s += 0.04 * Math.sin(TAU * freq * 3 * t);
    buf[idx] += s * env * gain * 0.2;
  }
}

/** 警报音：在 f0/f1 间往返扫频 */
function addSiren(buf, { sweep = [660, 990], period = 1.0, cycles = 5, gain = 1 } = {}) {
  const sr = SAMPLE_RATE;
  const len = Math.floor(period * cycles * sr);
  let phase = 0;
  for (let i = 0; i < len; i += 1) {
    const t = i / sr;
    const cyclePos = (t % period) / period;
    const shape = Math.sin(Math.PI * cyclePos) ** 0.7; // 每个周期起伏
    const freq = sweep[0] + (sweep[1] - sweep[0]) * Math.sin(Math.PI * cyclePos);
    phase += (TAU * freq) / sr;
    const s = Math.sin(phase) + 0.25 * Math.sin(phase * 2);
    buf[i] += s * shape * gain * 0.18;
  }
}

/** 简易延迟混响（两个反馈抽头） */
function addEcho(buf) {
  const sr = SAMPLE_RATE;
  const d1 = Math.floor(0.13 * sr);
  const d2 = Math.floor(0.267 * sr);
  const out = new Float32Array(buf.length);
  for (let i = 0; i < buf.length; i += 1) {
    let s = buf[i];
    if (i >= d1) s += out[i - d1] * 0.22;
    if (i >= d2) s += out[i - d2] * 0.12;
    out[i] = s;
  }
  return out;
}

/** 归一化 + 首尾淡入淡出 + 软限幅 */
function master(buf, durationSec) {
  const sr = SAMPLE_RATE;
  const total = Math.floor(durationSec * sr) + Math.floor(0.25 * sr);
  const out = new Float32Array(total);
  out.set(buf.subarray(0, Math.min(buf.length, total)));
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  const norm = peak > 0 ? Math.min(1 / peak, 1 / 0.6) * PEAK : 1;
  const fade = Math.floor(0.012 * sr);
  for (let i = 0; i < out.length; i += 1) {
    let v = out[i] * norm;
    if (i < fade) v *= i / fade;
    const tail = out.length - i;
    if (tail < fade) v *= tail / fade;
    // 软限幅
    out[i] = Math.tanh(v * 1.1) / Math.tanh(1.1);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 音色渲染                                                            */
/* ------------------------------------------------------------------ */

function renderBell(def) {
  const spec = def.synth || {};
  const sr = SAMPLE_RATE;
  let duration = 3;
  let buf;

  if (spec.kind === 'chime') {
    const notes = spec.notes || [523.25, 659.25];
    const strike = spec.strike ?? 0.7;
    const tail = spec.tail ?? 2.4;
    duration = strike * (notes.length - 1) + tail;
    buf = new Float32Array(Math.ceil((duration + 0.4) * sr));
    notes.forEach((freq, i) => {
      addChime(buf, i * strike, freq, { tail, gain: spec.gain ?? 1 });
    });
  } else if (spec.kind === 'melody') {
    const notes = spec.notes || [523.25];
    const step = spec.step ?? 0.6;
    const tail = spec.tail ?? 1.6;
    duration = step * (notes.length - 1) + tail;
    buf = new Float32Array(Math.ceil((duration + 0.4) * sr));
    notes.forEach((freq, i) => {
      addChime(buf, i * step, freq, { tail, gain: spec.gain ?? 1 });
    });
  } else if (spec.kind === 'beep') {
    const notes = spec.notes || [880];
    const beep = spec.beep ?? 0.16;
    const gap = spec.gap ?? 0.4;
    duration = (notes.length - 1) * gap + beep + 0.2;
    buf = new Float32Array(Math.ceil((duration + 0.2) * sr));
    notes.forEach((freq, i) => {
      addBeep(buf, i * gap, freq, beep, spec.gain ?? 1);
    });
  } else if (spec.kind === 'siren') {
    duration = (spec.period ?? 1) * (spec.cycles ?? 4);
    buf = new Float32Array(Math.ceil((duration + 0.2) * sr));
    addSiren(buf, spec);
  } else {
    // 兜底：单声钟
    duration = 2;
    buf = new Float32Array(Math.ceil((duration + 0.4) * sr));
    addChime(buf, 0, 660, { tail: duration, gain: 1 });
  }

  const wet = addEcho(buf);
  return { samples: master(wet, duration), durationSec: duration };
}

/* ------------------------------------------------------------------ */
/* WAV / MP3 输出                                                      */
/* ------------------------------------------------------------------ */

function encodeWav(float32) {
  const numSamples = float32.length;
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const v = Math.max(-1, Math.min(1, float32[i]));
    buffer.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buffer;
}

function hasFfmpeg() {
  const r = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

function toMp3(wavPath, mp3Path) {
  const r = spawnSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-codec:a', 'libmp3lame', '-b:a', '64k', '-ac', '1', mp3Path],
    { stdio: 'inherit' },
  );
  return !r.error && r.status === 0 && fs.existsSync(mp3Path);
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

function main() {
  fs.mkdirSync(ASSETS_BELLS_DIR, { recursive: true });
  const ffmpeg = hasFfmpeg();
  console.log(`TimeMane 内置铃声构建：${BUILTIN_BELLS.length} 个音色，采样率 ${SAMPLE_RATE}Hz，ffmpeg=${ffmpeg ? '可用' : '不可用（只生成 wav）'}`);

  const manifestBells = [];
  for (const def of BUILTIN_BELLS) {
    const { samples, durationSec } = renderBell(def);
    const wavPath = path.join(ASSETS_BELLS_DIR, def.wav);
    fs.writeFileSync(wavPath, encodeWav(samples));

    let mp3Ok = false;
    if (ffmpeg) {
      mp3Ok = toMp3(wavPath, path.join(ASSETS_BELLS_DIR, def.mp3));
    }
    const sizeKb = (fs.statSync(wavPath).size / 1024).toFixed(0);
    console.log(
      `  ✓ ${def.name.padEnd(4, '　')} ${durationSec.toFixed(2)}s  wav ${sizeKb}KB${mp3Ok ? '  mp3 ✓' : ''}`,
    );
    manifestBells.push({
      id: def.id,
      name: def.name,
      desc: def.desc,
      durationMs: Math.round(durationSec * 1000),
      wav: def.wav,
      ...(mp3Ok ? { mp3: def.mp3 } : {}),
    });
  }

  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    sampleRate: SAMPLE_RATE,
    testBellId: 'builtin-test',
    bells: manifestBells,
  };
  fs.writeFileSync(path.join(ASSETS_BELLS_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`✓ manifest.json 已生成于 ${path.relative(ROOT_DIR, ASSETS_BELLS_DIR)}\\manifest.json`);
}

main();
