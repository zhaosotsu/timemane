/**
 * 生成示例数据（文档 + 前端 mock 用）
 *   examples/state.sample.json   服务端持久化状态样例
 *   examples/api-sample.json     GET /api/state 的完整响应样例（含 runtime）
 * 运行：node tools/make-sample.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadBellCatalog, ROOT_DIR } from '../src/core/catalog.js';
import {
  buildTemplateSchedules,
  createState,
  normalizeState,
  toClientState,
} from '../src/core/state.js';
import { nextOccurrences, todayPlan } from '../src/core/scheduler.js';

const { bells } = loadBellCatalog();

const state = createState(bells);
state.settings.schoolName = '晨光实验学校';
state.settings.defaultVolume = 62;
state.settings.autoDiscover = true;

state.speakers = [
  {
    id: 'spk-demo-a',
    name: '教学楼A-小爱',
    location: '教学楼 A 一楼走廊',
    protocol: 'dlna',
    host: '192.168.1.20',
    port: 9999,
    udn: 'uuid:demo-a',
    model: '小爱音箱Pro',
    friendlyName: '小爱音箱',
    enabled: true,
    volume: 62,
    lastSeenAt: new Date().toISOString(),
    descriptionUrl: 'http://192.168.1.20:9999/description.xml',
  },
  {
    id: 'spk-demo-b',
    name: '操场-小爱',
    location: '操场广播柱',
    protocol: 'dlna',
    host: '192.168.1.21',
    port: 9999,
    udn: 'uuid:demo-b',
    model: '小米AI音箱',
    friendlyName: '小爱音箱',
    enabled: true,
    volume: 80,
    lastSeenAt: new Date(Date.now() - 90_000).toISOString(),
    descriptionUrl: 'http://192.168.1.21:9999/description.xml',
  },
  {
    id: 'spk-demo-local',
    name: '服务器本机声卡',
    location: '广播室主机',
    protocol: 'local',
    host: '127.0.0.1',
    port: 0,
    enabled: false,
    volume: null,
    udn: '',
    model: '',
    friendlyName: '本机音频',
    descriptionUrl: '',
  },
];

state.schedules = buildTemplateSchedules('middle', bells);
state.calendar = {
  termStart: '2026-09-01',
  termEnd: '2027-01-20',
  overrides: [
    { date: '2026-05-01', kind: 'holiday', name: '劳动节', skip: [], extra: [] },
    { date: '2026-02-22', kind: 'workday', name: '春节调休上班', skip: [], extra: [] },
    {
      date: '2026-12-11',
      kind: 'custom',
      name: '学校运动会',
      skip: [state.schedules[3]?.id].filter(Boolean),
      extra: [
        { time: '08:30', bellId: 'builtin-pre', name: '运动会集合', volume: 75, targets: ['all'] },
        { time: '09:00', bellId: 'builtin-assembly', name: '运动会开始', volume: 80, targets: ['all'] },
      ],
    },
  ],
};

const firedKey = state.schedules[0]?.id;
state.runtime.fired = {
  '2026-12-10': [`schedule:${firedKey}`],
};

state.logs = [
  {
    id: 'log-demo-1',
    at: new Date(Date.now() - 20 * 60_000).toISOString(),
    level: 'info',
    type: 'play',
    title: '早读 · 预备铃',
    detail: '教学楼A-小爱 播放成功',
    result: 'ok',
    scheduleId: state.schedules[0]?.id || '',
    bellId: 'builtin-pre',
    speakerIds: ['spk-demo-a'],
    source: 'schedule',
  },
  {
    id: 'log-demo-2',
    at: new Date(Date.now() - 19 * 60_000).toISOString(),
    level: 'warn',
    type: 'play',
    title: '早读 · 预备铃',
    detail: '操场-小爱 超时未响应，已重试 1 次仍失败',
    result: 'fail',
    scheduleId: state.schedules[0]?.id || '',
    bellId: 'builtin-pre',
    speakerIds: ['spk-demo-b'],
    source: 'schedule',
  },
  {
    id: 'log-demo-3',
    at: new Date(Date.now() - 3 * 3600_000).toISOString(),
    level: 'info',
    type: 'discover',
    title: '发现音箱',
    detail: '发现 2 台 DLNA 渲染器',
    result: 'ok',
    scheduleId: '',
    bellId: '',
    speakerIds: [],
    source: 'system',
  },
];

const normalized = normalizeState(state, bells);
normalized.version = 42;

const outDir = path.join(ROOT_DIR, 'examples');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'state.sample.json'), `${JSON.stringify(normalized, null, 2)}\n`);

const now = new Date();
const runtime = {
  server: {
    version: '1.0.0',
    node: process.version,
    platform: process.platform,
    port: 8787,
    lanIp: '192.168.1.100',
    lanIps: ['192.168.1.100'],
    startedAt: new Date(now.getTime() - 3 * 3600_000).toISOString(),
    uptimeMs: 3 * 3600_000,
  },
  now: now.toISOString(),
  nowMs: now.getTime(),
  today: todayPlan(normalized, now),
  next: nextOccurrences(normalized, now, 10),
  playing: null,
  clients: [
    { id: 'c-demo-win', platform: 'windows', name: '广播室电脑', ip: '192.168.1.100', lastSeenAt: now.toISOString(), userAgent: 'Mozilla/5.0 (Windows NT 10.0)' },
    { id: 'c-demo-android', platform: 'android', name: '值班手机', ip: '192.168.1.88', lastSeenAt: now.toISOString(), userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
  ],
  speakers: {
    'spk-demo-a': { online: true, checkedAt: now.toISOString(), detail: 'ok', transport: 'STOPPED' },
    'spk-demo-b': { online: false, checkedAt: now.toISOString(), detail: '连接超时', transport: '' },
    'spk-demo-local': { online: true, checkedAt: now.toISOString(), detail: '本机声卡可用', transport: '' },
  },
  auth: { pinEnabled: false },
  scheduler: { lastTickAt: now.toISOString(), tickMs: 1000, graceSeconds: 90 },
};

fs.writeFileSync(
  path.join(outDir, 'api-sample.json'),
  `${JSON.stringify({ state: toClientState(normalized), runtime }, null, 2)}\n`,
);

console.log('✓ examples/state.sample.json');
console.log('✓ examples/api-sample.json');
console.log(`  日程 ${normalized.schedules.length} 条，铃声 ${normalized.bells.length} 个，音箱 ${normalized.speakers.length} 台`);
