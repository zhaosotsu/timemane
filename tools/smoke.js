/**
 * TimeMane 端到端冒烟测试（lead 验收用，独立于后端单元测试）
 * 覆盖：健康检查 / 状态 / 静态页 / 音频 Range / 路径穿越 / SSE / 模拟模式真实打铃链路 / 清理
 *
 * 用法：
 *   node tools/smoke.js                      # 默认 http://127.0.0.1:8787
 *   BASE_URL=http://127.0.0.1:8899 node tools/smoke.js
 * 退出码：0 全部通过；1 有失败。
 */
import process from 'node:process';

const BASE = (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 8787}`).replace(/\/$/, '');
const results = [];
let token = '';

async function req(method, path, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers['X-Token'] = token;
  let payload;
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) {
      payload = body;
    } else if (typeof body === 'string') {
      headers['Content-Type'] = headers['Content-Type'] || 'audio/mpeg';
      payload = body;
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || '', ms: Date.now() - started });
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, detail: err?.message || String(err), ms: Date.now() - started });
    console.log(`  ✗ ${name} — ${err?.message || err}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const pad2 = (n) => String(n).padStart(2, '0');
const timeKey = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

async function main() {
  console.log(`TimeMane 冒烟测试 → ${BASE}`);
  const created = { scheduleId: null, speakerId: null, calendar: null, settings: null, overrideAdded: false };

  await check('GET /api/health', async () => {
    const r = await req('GET', '/api/health');
    assert(r.status === 200 && r.json?.ok === true, `status=${r.status} body=${r.text.slice(0, 120)}`);
    return `v${r.json.version} ${r.json.name}`;
  });

  await check('GET /api/auth', async () => {
    const r = await req('GET', '/api/auth');
    assert(r.status === 200 && typeof r.json?.pinEnabled === 'boolean', `status=${r.status}`);
    assert(r.json.pinEnabled === false, '本环境未设 PIN，应免鉴权（若已设 PIN 请预期失败）');
    return '未启用 PIN';
  });

  let state;
  await check('GET /api/state 结构', async () => {
    const r = await req('GET', '/api/state');
    assert(r.status === 200, `status=${r.status}`);
    state = r.json.state;
    assert(state && Array.isArray(state.schedules) && Array.isArray(state.bells) && Array.isArray(state.speakers), '缺少 state 主要字段');
    assert(state.settings.pinHash === undefined && state.settings.pinEnabled === false, '客户端状态不应含 pinHash');
    const runtime = r.json.runtime;
    assert(runtime?.today && Array.isArray(runtime.today.items), 'runtime.today 缺失');
    assert(runtime?.next && Array.isArray(runtime.next), 'runtime.next 缺失');
    assert(typeof runtime.nowMs === 'number', 'runtime.nowMs 缺失');
    return `${state.schedules.length} 日程 / ${state.bells.length} 铃声 / ${state.speakers.length} 音箱 / 今日 ${runtime.today.items.length} 条`;
  });

  await check('GET / 静态页', async () => {
    const r = await req('GET', '/');
    assert(r.status === 200, `status=${r.status}`);
    assert(/<html/i.test(r.text), '非 HTML');
    assert(r.text.includes('TimeMane'), '页面未包含 TimeMane');
    return `${Buffer.byteLength(r.text)} bytes`;
  });

  await check('音频 Range 请求（206）', async () => {
    const r = await req('GET', '/audio/builtin/builtin-class.mp3', undefined, { Range: 'bytes=0-99' });
    assert(r.status === 206, `status=${r.status}（期望 206）`);
    assert((r.headers.get('content-range') || '').startsWith('bytes 0-99/'), `Content-Range=${r.headers.get('content-range')}`);
    assert(['audio/mpeg', 'audio/mp3'].includes((r.headers.get('content-type') || '').split(';')[0]), `Content-Type=${r.headers.get('content-type')}`);
    return r.headers.get('content-range');
  });

  await check('音频 HEAD 请求', async () => {
    const r = await req('HEAD', '/audio/builtin/builtin-class.wav');
    assert(r.status === 200, `status=${r.status}`);
    assert(Number(r.headers.get('content-length') || 0) > 1000, 'Content-Length 异常');
    return `${r.headers.get('content-length')} bytes`;
  });

  await check('路径穿越被拒绝', async () => {
    const tries = [
      '/audio/builtin/..%2f..%2fpackage.json',
      '/audio/builtin/%2e%2e/%2e%2e/package.json',
      '/audio/upload/..%2f..%2f..%2fpackage.json',
    ];
    for (const p of tries) {
      const r = await req('GET', p);
      assert(r.status !== 200 || !r.text.includes('"name": "timemane"'), `${p} 泄露了 package.json（status=${r.status}）`);
    }
    return '3 种方式均被拒绝';
  });

  await check('SSE 收到 hello 并推送 state 变更', async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${BASE}/api/events?clientId=smoke-client`, { signal: ctrl.signal });
      assert(res.status === 200, `status=${res.status}`);
      assert((res.headers.get('content-type') || '').includes('text/event-stream'), `Content-Type=${res.headers.get('content-type')}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const readUntil = async (needle, timeoutMs) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (buf.includes(needle)) return true;
          const { value, done } = await reader.read();
          if (done) return false;
          buf += decoder.decode(value, { stream: true });
        }
        return false;
      };
      assert(await readUntil('event: hello', 4000), '未收到 hello 事件');
      // 触发一次 presence 变更，服务端应广播 state
      const presence = await req('POST', '/api/presence', { clientId: 'smoke-client', platform: 'windows', name: '冒烟测试' });
      assert(presence.status === 200, `presence status=${presence.status}`);
      assert(await readUntil('event: state', 5000), '未收到 state 事件');
      reader.cancel().catch(() => {});
      return 'hello + state(presence)';
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
  });

  await check('打铃全链路（模拟模式，实际触发调度）', async () => {
    // 1. 保存现场
    const origState = (await req('GET', '/api/state')).json.state;
    created.settings = { dryRun: origState.settings.dryRun, muteAll: origState.settings.muteAll };
    created.calendar = origState.calendar;

    // 2. 打开模拟模式，关闭静音
    let r = await req('PATCH', '/api/settings', { dryRun: true, muteAll: false });
    assert(r.status === 200, `PATCH settings status=${r.status} ${r.text.slice(0, 150)}`);

    // 3. 若今天是周末，加一条「调休上班」覆盖，确保能被调度
    const now = new Date();
    const dk = dayKey(now);
    const overrides = Array.isArray(origState.calendar?.overrides) ? [...origState.calendar.overrides] : [];
    const isWeekend = now.getDay() === 0 || now.getDay() === 6;
    if (isWeekend && !overrides.some((o) => o.date === dk)) {
      r = await req('PUT', '/api/calendar', {
        termStart: origState.calendar?.termStart || '',
        termEnd: origState.calendar?.termEnd || '',
        overrides: [...overrides, { date: dk, kind: 'workday', name: '冒烟测试', skip: [], extra: [] }],
      });
      assert(r.status === 200, `PUT calendar status=${r.status}`);
      created.overrideAdded = true;
    }

    // 4. 添加一台假音箱（模拟模式不会真的联网）
    r = await req('POST', '/api/speakers', { name: '冒烟测试音箱', host: '127.0.0.1', port: 9999 });
    assert(r.status === 200 || r.status === 201, `POST speakers status=${r.status} ${r.text.slice(0, 120)}`);
    const spk = (r.json?.state?.speakers || []).find((s) => s.name === '冒烟测试音箱');
    assert(spk, '未找到新增音箱');
    created.speakerId = spk.id;
    if (spk.enabled === false) await req('PATCH', `/api/speakers/${spk.id}`, { enabled: true });

    // 5. 在当前这一分钟创建日程 → 下一 tick 应触发（90s 宽限内）
    const scheduleName = '冒烟测试日程';
    r = await req('POST', '/api/schedules', {
      name: scheduleName,
      time: timeKey(now),
      days: [],
      bellId: 'builtin-test',
      type: 'notice',
      enabled: true,
      targets: ['all'],
      volume: 50,
    });
    assert(r.status === 201 || r.status === 200, `POST schedules status=${r.status} ${r.text.slice(0, 200)}`);
    const sched = (r.json?.state?.schedules || []).find((s) => s.name === scheduleName);
    assert(sched, '未找到新增日程');
    created.scheduleId = sched.id;

    // 6. 轮询直到日志出现该日程的播放记录（最多 15s）
    const deadline = Date.now() + 15000;
    let log = null;
    let todayItem = null;
    while (Date.now() < deadline) {
      const snap = (await req('GET', '/api/state')).json;
      log = (snap.state.logs || []).find((l) => l.scheduleId === created.scheduleId);
      todayItem = (snap.runtime?.today?.items || []).find((i) => i.scheduleId === created.scheduleId);
      if (log) break;
      await new Promise((res) => setTimeout(res, 700));
    }
    assert(log, '15s 内未触发打铃（未产生日志）');
    assert(todayItem?.fired === true, '今日计划中该条目未标记已触发');
    assert(log.result === 'ok' || log.result === 'warn', `日志结果=${log.result} detail=${log.detail}`);
    return `${log.title} → ${log.detail}（${log.result}）`;
  });

  await check('清理测试数据', async () => {
    const errors = [];
    if (created.scheduleId) {
      const r = await req('DELETE', `/api/schedules/${created.scheduleId}`);
      if (r.status >= 300) errors.push(`删除日程 ${r.status}`);
    }
    if (created.speakerId) {
      const r = await req('DELETE', `/api/speakers/${created.speakerId}`);
      if (r.status >= 300) errors.push(`删除音箱 ${r.status}`);
    }
    if (created.calendar) {
      const r = await req('PUT', '/api/calendar', {
        termStart: created.calendar.termStart || '',
        termEnd: created.calendar.termEnd || '',
        overrides: created.calendar.overrides || [],
      });
      if (r.status >= 300) errors.push(`恢复日历 ${r.status}`);
    }
    if (created.settings) {
      const r = await req('PATCH', '/api/settings', created.settings);
      if (r.status >= 300) errors.push(`恢复设置 ${r.status}`);
    }
    assert(errors.length === 0, errors.join('; '));
    return '已删除临时日程/音箱，恢复日历与设置';
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过，用时 ${results.reduce((s, r) => s + r.ms, 0)}ms`);
  if (failed.length) {
    console.log('失败项：');
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
    process.exitCode = 1;
  } else {
    console.log('✓ 冒烟测试全部通过');
  }
}

main().catch((err) => {
  console.error('冒烟测试异常终止：', err);
  process.exitCode = 1;
});
