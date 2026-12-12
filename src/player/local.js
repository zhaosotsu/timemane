/**
 * 本机播放兜底（Windows PowerShell）
 * - wav：System.Media.SoundPlayer 同步播放（阻塞在子进程里，不阻塞服务器事件循环）
 * - 其他（mp3/m4a/ogg/flac）：presentationCore MediaPlayer 异步播放，按真实时长播完再停
 *   （durationMs 只允许作为 1 小时安全上限，不能小于真实时长，否则长铃声会被硬截断）
 * - 非 Windows：返回不支持（中文说明）
 * 全部通过子进程执行，stop 时终止子进程。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IS_WINDOWS = process.platform === 'win32';

function extensionOf(file) {
  return path.extname(String(file || '')).toLowerCase();
}

/** 单引号转义（PowerShell 单引号字符串里 '' 表示一个 '） */
function psQuote(value) {
  return String(value ?? '').replace(/'/g, "''");
}

/** 构建 wav 播放脚本（导出供测试断言） */
export function buildWavScript(file) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$player = New-Object System.Media.SoundPlayer '${psQuote(file)}'`,
    '$player.PlaySync()',
  ].join('; ');
}

/**
 * 单次本机播放的最长时长（毫秒）
 * - 与状态层 durationMs 归一化上限（1 小时）保持一致
 * - 这只是「安全上限」，实际播放时长取自上传时探测到的真实时长（durationMs）；
 *   不要调小，否则长铃声会被硬截断
 */
export const MAX_LOCAL_DURATION_MS = 3_600_000;

/** 构建 mp3/m4a/ogg/flac 播放脚本（导出供测试断言） */
export function buildMediaScript(file, durationMs, volume) {
  const duration = Math.max(500, Math.min(MAX_LOCAL_DURATION_MS, Math.round(Number(durationMs) || 5000)));
  // 音量归一化：0 是合法静音；只有未传/非法值才回落到默认 60
  const rawVolume = volume === null || volume === undefined ? Number.NaN : Number(volume);
  const volumeValue = Math.max(0, Math.min(100, Math.round(Number.isFinite(rawVolume) ? rawVolume : 60))) / 100;
  let uri = '';
  try {
    uri = pathToFileURL(file).href;
  } catch {
    uri = String(file || '').replace(/\\/g, '/');
  }
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName presentationCore',
    '$player = New-Object System.Windows.Media.MediaPlayer',
    `$player.Open([uri]::new('${psQuote(uri)}'))`,
    `$player.Volume = ${volumeValue}`,
    'Start-Sleep -Milliseconds 500',
    '$player.Play()',
    // durationMs 来自上传时的 ffprobe/WAV 头，等于音频真实时长；这里等它播完再停。
    // 不要用固定的小值（旧版 180s 会把 4 分钟的铃声硬截断），1 小时只是安全上限。
    `Start-Sleep -Milliseconds ${duration}`,
    '$player.Stop()',
    '$player.Close()',
  ].join('; ');
}

/**
 * 创建本机播放器
 * @returns {{
 *   supported: boolean,
 *   play: (options: {file:string, durationMs?:number, volume?:number}) => Promise<{ok:boolean, detail:string}>,
 *   stop: () => {ok:boolean, detail:string},
 *   check: () => {online:boolean, detail:string, transport:string},
 *   dispose: () => void,
 * }}
 */
export function createLocalPlayer() {
  /** @type {import('node:child_process').ChildProcess|null} */
  let child = null;
  let disposed = false;

  function clearChild() {
    child = null;
  }

  function stop() {
    const current = child;
    child = null;
    if (current) {
      try {
        current.kill();
      } catch {
        /* 进程可能已退出 */
      }
    }
    return { ok: true, detail: '已停止本机播放' };
  }

  async function play({ file, durationMs = 5000, volume = 60 } = {}) {
    if (!IS_WINDOWS) {
      return { ok: false, detail: '本机播放仅支持 Windows' };
    }
    if (!file) {
      return { ok: false, detail: '缺少本机音频文件路径' };
    }
    if (disposed) {
      return { ok: false, detail: '播放器已关闭' };
    }
    stop();
    const script = extensionOf(file) === '.wav'
      ? buildWavScript(file)
      : buildMediaScript(file, durationMs, volume);

    return new Promise((resolve) => {
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      let proc;
      try {
        proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch (error) {
        settle({ ok: false, detail: `本机播放启动失败：${error?.message || error}` });
        return;
      }
      child = proc;

      proc.once('spawn', () => settle({ ok: true, detail: '本机声卡播放' }));
      proc.once('error', (error) => {
        if (child === proc) clearChild();
        settle({ ok: false, detail: `本机播放失败：${error?.message || error}` });
      });
      proc.once('exit', () => {
        if (child === proc) clearChild();
      });

      // 兜底：极端情况下 spawn 事件未触发也不永久挂起
      const guard = setTimeout(() => settle({ ok: true, detail: '本机声卡播放' }), 1500);
      if (typeof guard.unref === 'function') guard.unref();
    });
  }

  function check() {
    if (!IS_WINDOWS) {
      return { online: false, detail: '本机播放仅支持 Windows 服务器', transport: '' };
    }
    return { online: true, detail: '本机声卡可用（Windows）', transport: '' };
  }

  function dispose() {
    disposed = true;
    stop();
  }

  return {
    supported: IS_WINDOWS,
    play,
    stop,
    check,
    dispose,
  };
}
