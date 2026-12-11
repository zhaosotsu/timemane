/**
 * 本地 Mock API（仅开发/预览用，不属于生产服务器）
 * - 复用 examples/state.sample.json + src/core 计算真实 runtime
 * - 服务 public/ 静态文件、内置音频、核心写接口（内存态，重启即还原）
 * 用途：后端未就绪时预览前端；或离线演示 UI。
 *
 * 运行：node tools/mock-api.js   （默认 http://127.0.0.1:8900）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSETS_BELLS_DIR, loadBellCatalog, ROOT_DIR } from '../src/core/catalog.js';
import { normalizeState, toClientState, newId, touchState } from '../src/core/state.js';
import { nextOccurrences, todayPlan } from '../src/core/scheduler.js';

const PORT = Number(process.env.MOCK_PORT || 8900);
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const UPLOAD_DIR = path.join(ROOT_DIR, 'data', 'bells', 'uploads');
const { bells } = loadBellCatalog();

let state = normalizeState(JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'examples', 'state.sample.json'), 'utf8')), bells);
state.settings.pinHash = '';
// 演示用：让示例数据里的 DLNA 音箱显示为在线，截图/预览更直观
const demoCheckedAt = new Date().toISOString();
state.runtime.speakersStatus = {
  'spk-demo-a': { online: true, checkedAt: demoCheckedAt, detail: '演示数据：在线', transport: 'STOPPED' },
  'spk-demo-b': { online: true, checkedAt: demoCheckedAt, detail: '演示数据：在线', transport: 'STOPPED' },
};
const startedAt = new Date();

const sseClients = new Set();
const PRESENCE = [
  { id: 'c-mock-win', platform: 'windows', name: '广播室电脑', ip: '192.168.1.100', lastSeenAt: new Date().toISOString(), userAgent: 'Mock' },
  { id: 'c-mock-android', platform: 'android', name: '值班手机', ip: '192.168.1.88', lastSeenAt: new Date().toISOString(), userAgent: 'Mock' },
];

function runtime() {
  const now = new Date();
  return {
    server: {
      version: '1.4.0-mock',
      node: process.version,
      platform: process.platform,
      port: PORT,
      lanIp: '192.168.1.100',
      lanIps: ['192.168.1.100'],
      startedAt: startedAt.toISOString(),
      uptimeMs: Date.now() - startedAt.getTime(),
    },
    now: now.toISOString(),
    nowMs: now.getTime(),
    today: todayPlan(state, now),
    next: nextOccurrences(state, now, 20),
    playing: state.runtime.playing,
    clients: PRESENCE,
    speakers: state.runtime.speakersStatus,
    auth: { pinEnabled: false },
    scheduler: { lastTickAt: now.toISOString(), tickMs: 1000, graceSeconds: 90 },
  };
}

function snapshot() {
  return { state: toClientState(state), runtime: runtime() };
}

function broadcast() {
  const payload = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of sseClients) res.write(payload);
}

function commit(mutator) {
  mutator(state);
  state = normalizeState(state, bells, { keepEphemeral: true });
  touchState(state);
  broadcast();
  return snapshot();
}

function log(entry) {
  state.logs.unshift({
    id: newId('log'),
    at: new Date().toISOString(),
    level: 'info',
    result: 'ok',
    speakerIds: [],
    ...entry,
  });
  state.logs = state.logs.slice(0, 500);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveFile(req, res, filePath, mime) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const range = req.headers.range;
  const type = mime || MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? Number(m[1]) : 0;
    let end = m && m[2] ? Number(m[2]) : stat.size - 1;
    if (start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, pathname, query) {
  const method = req.method;
  const seg = pathname.replace(/^\/api\//, '').split('/').filter(Boolean);

  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, name: 'timemane', version: '1.4.0-mock', uptimeMs: Date.now() - startedAt.getTime(), time: new Date().toISOString() });
  }
  if (method === 'GET' && pathname === '/api/auth') return sendJson(res, 200, { pinEnabled: false });
  if (method === 'POST' && pathname === '/api/login') return sendJson(res, 200, { token: 'mock-token', pinEnabled: false });
  if (method === 'GET' && pathname === '/api/state') return sendJson(res, 200, snapshot());
  if (method === 'GET' && pathname === '/api/talk/status') {
    // 预览用：没有真实 WebSocket，返回静态状态
    return sendJson(res, 200, {
      talker: null,
      listeners: 0,
      stats: { framesIn: 0, bytesIn: 0, framesOut: 0, talkTotalMs: 0 },
      updatedAt: new Date().toISOString(),
      httpsPort: 8443,
      httpsReady: false,
      lanIp: '192.168.1.100',
      mdnsHost: 'timemane.local',
    });
  }
  if (method === 'GET' && pathname === '/api/logs') {
    const limit = Math.min(500, Number(query.get('limit') || 200));
    return sendJson(res, 200, { logs: state.logs.slice(0, limit) });
  }
  if (method === 'GET' && pathname === '/api/backup') {
    return sendJson(res, 200, { exportedAt: new Date().toISOString(), version: state.version, state: toClientState(state) });
  }

  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ clientId: query.get('clientId') || 'mock', serverNow: new Date().toISOString() })}\n\n`);
    res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    sseClients.add(res);
    const ping = setInterval(() => res.write(`event: ping\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`), 15000);
    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
    return undefined;
  }

  const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await readBody(req) : Buffer.alloc(0);
  let json = {};
  if (body.length && (req.headers['content-type'] || '').includes('application/json')) {
    try {
      json = JSON.parse(body.toString('utf8'));
    } catch {
      return sendJson(res, 400, { error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } });
    }
  }

  // settings
  if (method === 'PATCH' && pathname === '/api/settings') {
    return sendJson(res, 200, commit((s) => Object.assign(s.settings, json)));
  }
  if (method === 'POST' && pathname === '/api/settings/pin') {
    return sendJson(res, 200, commit((s) => { s.settings.pinHash = json.pin ? 'a'.repeat(64) : ''; }));
  }

  // schedules
  if (pathname === '/api/schedules' && method === 'POST') {
    const r = commit((s) => {
      s.schedules.push({ id: newId('sched'), enabled: true, targets: ['all'], volume: null, remark: '', name: '新日程', ...json });
    });
    return sendJson(res, 201, r);
  }
  if (seg[0] === 'schedules' && seg[1] === 'bulk' && method === 'POST') {
    const ids = Array.isArray(json.ids) && json.ids.length ? new Set(json.ids) : null;
    const r = commit((s) => {
      const target = s.schedules.filter((x) => !ids || ids.has(x.id));
      if (json.action === 'delete') s.schedules = s.schedules.filter((x) => !target.includes(x));
      if (json.action === 'enable') target.forEach((x) => { x.enabled = true; });
      if (json.action === 'disable') target.forEach((x) => { x.enabled = false; });
      if (json.action === 'shift') {
        for (const x of target) {
          const [h, m] = x.time.split(':').map(Number);
          const total = h * 60 + m + (json.minutes || 0);
          if (total >= 0 && total < 1440) x.time = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
        }
      }
    });
    return sendJson(res, 200, { ...r, affected: 0 });
  }
  if (seg[0] === 'schedules' && seg[1] === 'template' && method === 'POST') {
    const { buildTemplateSchedules } = await import('../src/core/state.js');
    const rows = buildTemplateSchedules(json.template || 'middle', bells);
    const r = commit((s) => { if (json.replace) s.schedules = rows; else s.schedules.push(...rows); });
    return sendJson(res, 200, { ...r, created: rows.length });
  }
  if (seg[0] === 'schedules' && seg[1] && method === 'PATCH') {
    return sendJson(res, 200, commit((s) => {
      const item = s.schedules.find((x) => x.id === seg[1]);
      if (item) Object.assign(item, json);
    }));
  }
  if (seg[0] === 'schedules' && seg[1] && method === 'DELETE') {
    return sendJson(res, 200, commit((s) => { s.schedules = s.schedules.filter((x) => x.id !== seg[1]); }));
  }

  // bells
  if (seg[0] === 'bells' && seg[1] === 'upload' && method === 'POST') {
    const rawName = query.get('name') || 'upload.mp3';
    const ext = (path.extname(rawName) || '.mp3').toLowerCase().replace(/[^.a-z0-9]/g, '');
    const id = newId('bell');
    const file = `${id}${ext}`;
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(path.join(UPLOAD_DIR, file), body);
    const bell = { id, name: path.basename(rawName, ext).slice(0, 40) || '自定义铃声', kind: 'upload', desc: '上传的音频', durationMs: 3000, file, mime: 'audio/mpeg', sizeBytes: body.length, uploadedAt: new Date().toISOString() };
    const r = commit((s) => { s.bells.push(bell); });
    return sendJson(res, 201, { ...r, bell });
  }
  if (seg[0] === 'bells' && seg[1] && method === 'PATCH') {
    return sendJson(res, 200, commit((s) => {
      const bell = s.bells.find((b) => b.id === seg[1]);
      if (bell) bell.name = json.name || bell.name;
    }));
  }
  if (seg[0] === 'bells' && seg[1] && method === 'DELETE') {
    return sendJson(res, 200, commit((s) => { s.bells = s.bells.filter((b) => b.id !== seg[1] || b.kind === 'builtin'); }));
  }

  // speakers
  if (method === 'POST' && pathname === '/api/speakers/discover') {
    await new Promise((r) => setTimeout(r, 1200));
    return sendJson(res, 200, {
      found: [
        { udn: 'uuid:mock-1', friendlyName: '小爱音箱', modelName: '小爱音箱Pro', host: '192.168.1.20', port: 9999, location: 'http://192.168.1.20:9999/description.xml', descriptionUrl: 'http://192.168.1.20:9999/description.xml' },
        { udn: 'uuid:mock-2', friendlyName: '小爱音箱', modelName: '小爱音箱HD', host: '192.168.1.21', port: 9999, location: 'http://192.168.1.21:9999/description.xml', descriptionUrl: 'http://192.168.1.21:9999/description.xml' },
      ],
      tookMs: 1200,
    });
  }
  if (method === 'POST' && pathname === '/api/speakers/probe') {
    return sendJson(res, 200, { found: { udn: `uuid:mock-${json.host}`, friendlyName: '小爱音箱', modelName: '小爱音箱Pro', host: json.host, port: json.port || 9999, descriptionUrl: `http://${json.host}:${json.port || 9999}/description.xml` } });
  }
  if (method === 'POST' && pathname === '/api/speakers') {
    const spk = { id: newId('spk'), enabled: true, volume: null, location: '', udn: '', model: '', friendlyName: '', protocol: 'dlna', port: 9999, ...json };
    if (!spk.id) spk.id = newId('spk');
    const r = commit((s) => { s.speakers.push(spk); });
    return sendJson(res, 200, r);
  }
  if (seg[0] === 'speakers' && seg[1] && seg[2]) {
    if (method === 'POST' && seg[2] === 'check') {
      return sendJson(res, 200, { ...snapshot(), status: { online: true, detail: 'ok' } });
    }
    if (method === 'POST' && seg[2] === 'test') {
      log({ type: 'play', title: '测试播放', detail: '模拟模式：测试播放成功', source: 'manual', speakerIds: [seg[1]] });
      broadcast();
      return sendJson(res, 200, { results: [{ speakerId: seg[1], speakerName: '音箱', ok: true, detail: '模拟播放' }] });
    }
    if (method === 'POST' && seg[2] === 'volume') {
      return sendJson(res, 200, commit((s) => {
        const spk = s.speakers.find((x) => x.id === seg[1]);
        if (spk) spk.volume = json.volume;
      }));
    }
  }
  if (seg[0] === 'speakers' && seg[1] && method === 'PATCH') {
    return sendJson(res, 200, commit((s) => {
      const spk = s.speakers.find((x) => x.id === seg[1]);
      if (spk) Object.assign(spk, json);
    }));
  }
  if (seg[0] === 'speakers' && seg[1] && method === 'DELETE') {
    return sendJson(res, 200, commit((s) => { s.speakers = s.speakers.filter((x) => x.id !== seg[1]); }));
  }

  // playback
  if (method === 'POST' && pathname === '/api/play') {
    const bell = state.bells.find((b) => b.id === json.bellId) || state.bells[0];
    const targets = (json.targets || ['all']).includes('all') ? state.speakers.filter((s) => s.enabled) : state.speakers.filter((s) => (json.targets || []).includes(s.id));
    const durationMs = bell?.durationMs || 3000;
    const results = targets.map((s) => ({ speakerId: s.id, speakerName: s.name, ok: true, detail: '模拟播放' }));
    log({ type: 'play', title: `${json.name || bell?.name || '手动播放'} · ${bell?.name || ''}`, detail: '模拟模式：播放成功', source: 'manual', bellId: bell?.id, speakerIds: results.map((r) => r.speakerId) });
    state.runtime.playing = { startedAt: new Date().toISOString(), bellId: bell?.id, bellName: bell?.name, reason: json.name || '手动播放', source: 'manual', targets: targets.map((s) => s.id), durationMs, endsAtMs: Date.now() + durationMs, results };
    setTimeout(() => { state.runtime.playing = null; broadcast(); }, durationMs);
    broadcast();
    return sendJson(res, 200, { results, ...snapshot() });
  }
  if (method === 'POST' && pathname === '/api/stop') {
    state.runtime.playing = null;
    log({ type: 'stop', title: '停止播放', detail: '所有音箱已停止', source: 'manual' });
    broadcast();
    return sendJson(res, 200, { results: [], ...snapshot() });
  }
  if (method === 'POST' && pathname === '/api/volume') {
    return sendJson(res, 200, commit((s) => {
      const targets = (json.targets || ['all']).includes('all') ? s.speakers : s.speakers.filter((x) => (json.targets || []).includes(x.id));
      targets.forEach((x) => { x.volume = json.volume; });
    }));
  }

  // calendar / logs / backup
  if (method === 'PUT' && pathname === '/api/calendar') {
    return sendJson(res, 200, commit((s) => { s.calendar = { termStart: json.termStart || '', termEnd: json.termEnd || '', overrides: json.overrides || [] }; }));
  }
  if (method === 'DELETE' && pathname === '/api/logs') {
    return sendJson(res, 200, commit((s) => { s.logs = []; }));
  }
  if (method === 'POST' && pathname === '/api/backup') {
    state = normalizeState(json.state, bells);
    touchState(state);
    broadcast();
    return sendJson(res, 200, snapshot());
  }

  return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `接口不存在：${method} ${pathname}` } });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = decodeURIComponent(u.pathname);
  try {
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname, u.searchParams);
    if (pathname === '/') return serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
    if (pathname.startsWith('/audio/builtin/')) {
      const name = path.basename(pathname);
      return serveFile(req, res, path.join(ASSETS_BELLS_DIR, name));
    }
    if (pathname.startsWith('/audio/upload/')) {
      return serveFile(req, res, path.join(UPLOAD_DIR, path.basename(pathname)));
    }
    const rel = pathname.replace(/^\/+/, '');
    const full = path.join(PUBLIC_DIR, rel);
    if (!full.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    return serveFile(req, res, full);
  } catch (err) {
    console.error('[mock]', err);
    if (!res.headersSent) sendJson(res, 500, { error: { code: 'MOCK_ERROR', message: String(err?.message || err) } });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`TimeMane Mock API → http://127.0.0.1:${PORT}`);
  console.log('（内存态，重启还原；仅用于前端预览）');
});
