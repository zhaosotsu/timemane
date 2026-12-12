/**
 * 本机声卡播放脚本单测（src/player/local.js）
 * 重点：长铃声（>3 分钟）不能被硬截断，按真实时长播完。
 * 运行：node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildMediaScript,
  buildWavScript,
  MAX_LOCAL_DURATION_MS,
} from '../src/player/local.js';

/** 长铃声样本：眼保健操录音 284955ms（4 分 45 秒） */
const LONG_BELL_MS = 284955;

test('local：长铃声按真实时长播放，不再被 3 分钟截断', () => {
  const script = buildMediaScript('C:\\bells\\long.m4a', LONG_BELL_MS, 60);
  assert.ok(script.includes(`Start-Sleep -Milliseconds ${LONG_BELL_MS}`), '应按铃声真实时长等待播放');
  assert.ok(!script.includes('Start-Sleep -Milliseconds 180000'), '不能再在 180000ms（旧版 3 分钟）就停');
});

test('local：超过 1 小时的异常时长才回落到安全上限', () => {
  assert.equal(MAX_LOCAL_DURATION_MS, 3_600_000);
  const script = buildMediaScript('C:\\bells\\x.mp3', 7_200_000, 60);
  assert.ok(script.includes(`Start-Sleep -Milliseconds ${MAX_LOCAL_DURATION_MS}`));
});

test('local：时长过短时按 500ms 保底', () => {
  const script = buildMediaScript('C:\\bells\\x.mp3', 10, 60);
  assert.ok(script.includes('Start-Sleep -Milliseconds 500'));
});

test('local：按铃声真实时长等待播完，Stop 在最后（旧版 3 分钟就 Stop）', () => {
  const script = buildMediaScript('C:\\bells\\x.m4a', LONG_BELL_MS, 60);
  const sleepAt = script.indexOf(`Start-Sleep -Milliseconds ${LONG_BELL_MS}`);
  const stopAt = script.indexOf('$player.Stop()');
  assert.ok(sleepAt > 0, '应按真实时长等待');
  assert.ok(stopAt > sleepAt, 'Stop 必须在等待播完之后');
});

test('local：音量归一化到 0–100（0 是静音，不能回落到 60）', () => {
  assert.ok(buildMediaScript('C:\\x.mp3', 5000, 0).includes('$player.Volume = 0'));
  assert.ok(buildMediaScript('C:\\x.mp3', 5000, 60).includes('$player.Volume = 0.6'));
  assert.ok(buildMediaScript('C:\\x.mp3', 5000, 120).includes('$player.Volume = 1'));
  assert.ok(buildMediaScript('C:\\x.mp3', 5000, -5).includes('$player.Volume = 0'));
  assert.ok(buildMediaScript('C:\\x.mp3', 5000, null).includes('$player.Volume = 0.6'));
});

test('local：wav 走 SoundPlayer.PlaySync，路径单引号正确转义', () => {
  const script = buildWavScript("C:\\bells\\O'Brien.wav");
  assert.ok(script.includes('System.Media.SoundPlayer'));
  assert.ok(script.includes("O''Brien.wav"));
  assert.ok(script.includes('PlaySync()'));
});
