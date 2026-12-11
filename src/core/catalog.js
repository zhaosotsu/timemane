/**
 * 内置铃声目录
 * - BUILTIN_BELLS 是内置铃声的「唯一定义」：build-bells.js 依据它合成音频并生成 manifest.json；
 *   运行时 loadBellCatalog() 优先读取 assets/bells/manifest.json（含真实时长），
 *   manifest 缺失时回退到这里的定义，保证服务仍能启动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ASSETS_BELLS_DIR = path.join(ROOT_DIR, 'assets', 'bells');
export const MANIFEST_PATH = path.join(ASSETS_BELLS_DIR, 'manifest.json');
export const UPLOAD_DIR = path.join(ROOT_DIR, 'data', 'bells', 'uploads');

/** 内置铃声音色定义（顺序即界面展示顺序） */
export const BUILTIN_BELLS = [
  {
    id: 'builtin-class',
    name: '上课铃',
    desc: '三声上行钟声，清亮有力，适合上课',
    durationMs: 4600,
    wav: 'builtin-class.wav',
    mp3: 'builtin-class.mp3',
    /** 合成参数，仅供 tools/build-bells.js 使用 */
    synth: { kind: 'chime', notes: [523.25, 659.25, 783.99], strike: 0.9, tail: 2.6, gain: 0.9 },
  },
  {
    id: 'builtin-break',
    name: '下课铃',
    desc: '三声下行钟声，轻松收束，适合下课',
    durationMs: 4200,
    wav: 'builtin-break.wav',
    mp3: 'builtin-break.mp3',
    synth: { kind: 'chime', notes: [783.99, 659.25, 523.25], strike: 0.8, tail: 2.4, gain: 0.9 },
  },
  {
    id: 'builtin-pre',
    name: '预备铃',
    desc: '两声温和提示音，提醒师生准备',
    durationMs: 2400,
    wav: 'builtin-pre.wav',
    mp3: 'builtin-pre.mp3',
    synth: { kind: 'beep', notes: [880, 880], beep: 0.32, gap: 0.5, gain: 0.75 },
  },
  {
    id: 'builtin-lunch',
    name: '午休铃',
    desc: '低沉柔和的钟声，适合午休开始/结束',
    durationMs: 5600,
    wav: 'builtin-lunch.wav',
    mp3: 'builtin-lunch.mp3',
    synth: { kind: 'chime', notes: [261.63, 329.63], strike: 1.4, tail: 3.2, gain: 0.7 },
  },
  {
    id: 'builtin-dismiss',
    name: '放学铃',
    desc: '五音旋律，轻快放松，适合放学',
    durationMs: 7000,
    wav: 'builtin-dismiss.wav',
    mp3: 'builtin-dismiss.mp3',
    synth: { kind: 'melody', notes: [392.0, 523.25, 659.25, 587.33, 523.25], step: 0.62, strike: 0.5, tail: 1.6, gain: 0.85 },
  },
  {
    id: 'builtin-assembly',
    name: '集合铃',
    desc: '紧凑三连音，适合课间操/集会集合',
    durationMs: 4000,
    wav: 'builtin-assembly.wav',
    mp3: 'builtin-assembly.mp3',
    synth: { kind: 'beep', notes: [1046.5, 1318.5, 1046.5, 1318.5, 1046.5, 1318.5], beep: 0.16, gap: 0.28, gain: 0.8 },
  },
  {
    id: 'builtin-notice',
    name: '提示音',
    desc: '单声「叮—咚」，用于通知、午休结束等',
    durationMs: 2000,
    wav: 'builtin-notice.wav',
    mp3: 'builtin-notice.mp3',
    synth: { kind: 'chime', notes: [659.25, 523.25], strike: 0.36, tail: 1.2, gain: 0.75 },
  },
  {
    id: 'builtin-emergency',
    name: '紧急警报',
    desc: '高低起伏的警报声，仅用于紧急广播',
    durationMs: 6000,
    wav: 'builtin-emergency.wav',
    mp3: 'builtin-emergency.mp3',
    synth: { kind: 'siren', sweep: [660, 990], period: 1.0, cycles: 5, gain: 0.8 },
  },
  {
    id: 'builtin-test',
    name: '测试音',
    desc: '三声短促测试音，用于调试音箱',
    durationMs: 2200,
    wav: 'builtin-test.wav',
    mp3: 'builtin-test.mp3',
    synth: { kind: 'beep', notes: [1000, 1000, 1000], beep: 0.15, gap: 0.4, gain: 0.6 },
  },
  {
    id: 'builtin-formal',
    name: '正式铃',
    desc: '两声同音钟声「叮—叮」，庄重明确；由「正式铃」规则在上课铃后 2 分钟自动播放',
    durationMs: 2750,
    wav: 'builtin-formal.wav',
    mp3: 'builtin-formal.mp3',
    synth: { kind: 'chime', notes: [523.25, 523.25], strike: 0.55, tail: 2.2, gain: 0.95 },
  },
];

/** 供后端使用的测试铃 id */
export const TEST_BELL_ID = 'builtin-test';

/**
 * 把内置铃声定义转换为状态模型里的 bells 条目
 * @param {object} def
 */
export function builtinBellToState(def) {
  return {
    id: def.id,
    name: def.name,
    kind: 'builtin',
    desc: def.desc,
    durationMs: def.durationMs,
    wav: def.wav,
    mp3: def.mp3,
  };
}

/**
 * 读取内置铃声目录（带 manifest 则使用真实时长/是否已生成音频）
 * @param {string} [assetsDir]
 * @returns {{ bells: object[], testBellId: string, assetsDir: string, manifest: object|null }}
 */
export function loadBellCatalog(assetsDir = ASSETS_BELLS_DIR) {
  const manifestPath = path.join(assetsDir, 'manifest.json');
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    manifest = null;
  }

  if (manifest && Array.isArray(manifest.bells) && manifest.bells.length > 0) {
    const bells = manifest.bells
      .filter((b) => b && typeof b.id === 'string')
      .map((b) => ({
        id: b.id,
        name: String(b.name || b.id),
        kind: 'builtin',
        desc: String(b.desc || ''),
        durationMs: Number.isFinite(b.durationMs) ? Math.max(200, Math.round(b.durationMs)) : 3000,
        wav: String(b.wav || `${b.id}.wav`),
        mp3: b.mp3 ? String(b.mp3) : undefined,
      }));
    return {
      bells,
      testBellId: typeof manifest.testBellId === 'string' ? manifest.testBellId : TEST_BELL_ID,
      assetsDir,
      manifest,
    };
  }

  // 回退：没有构建产物时使用定义（音频可能不存在，播放会失败，但不影响启动）
  const bells = BUILTIN_BELLS.map(builtinBellToState);
  return { bells, testBellId: TEST_BELL_ID, assetsDir, manifest: null };
}

/**
 * 返回铃声是否已生成音频文件
 * @param {object} bell
 * @param {string} [assetsDir]
 */
export function bellAudioExists(bell, assetsDir = ASSETS_BELLS_DIR) {
  if (!bell) return false;
  if (bell.kind === 'builtin') {
    return [bell.mp3, bell.wav].filter(Boolean).some((f) => fs.existsSync(path.join(assetsDir, f)));
  }
  return Boolean(bell.file) && fs.existsSync(path.join(UPLOAD_DIR, bell.file));
}
