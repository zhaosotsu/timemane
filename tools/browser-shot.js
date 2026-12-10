/**
 * 用 Chrome DevTools Protocol 截图 + 收集前端控制台错误（无需 puppeteer）。
 *
 * 用法：
 *   node tools/browser-shot.js <url> <输出png> [--width=1440] [--height=1000] [--mobile] [--delay=2500]
 *   node tools/browser-shot.js --plan=plan.json      # 同一浏览器会话内连续截多页（presence 不重复）
 *   SHOT_WIDTH / SHOT_HEIGHT / SHOT_MOBILE=1 / SHOT_DELAY / CHROME_PATH 环境变量也可
 *
 * plan.json 示例：
 *   [ { "url": "http://127.0.0.1:8787/#/dashboard", "out": "docs/images/dashboard.png", "width": 1440, "height": 1000,
 *       "delay": 2200, "evalFile": "click.js", "after": 700 },
 *     { "url": "http://127.0.0.1:8787/#/schedules", "out": "docs/images/schedules.png" },
 *     { "url": "http://127.0.0.1:8787/#/dashboard", "out": "docs/images/mobile.png", "width": 390, "height": 844, "mobile": true } ]
 * 注意：mobile 步骤会设置移动端 UA，建议放在最后。
 *
 * 退出码：0 截图成功；1 失败；2 有控制台错误/HTTP 失败（不影响截图）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import process from 'node:process';

const args = process.argv.slice(2);
const planFile = (args.find((a) => a.startsWith('--plan=')) || '').split('=')[1];
const url = args[0];
const outFile = args[1];
if (!planFile && (!url || !outFile)) {
  console.error('用法：node tools/browser-shot.js <url> <out.png> [--width=1440] [--height=1000] [--mobile] [--delay=2500]');
  console.error('  或：node tools/browser-shot.js --plan=plan.json');
  process.exit(1);
}

function flag(name, fallback) {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : fallback;
}
const width = Number(flag('width', process.env.SHOT_WIDTH || 1440));
const height = Number(flag('height', process.env.SHOT_HEIGHT || 1000));
const mobile = args.includes('--mobile') || process.env.SHOT_MOBILE === '1';
const delay = Number(flag('delay', process.env.SHOT_DELAY || 2500));
const evalFile = flag('eval-file', '');
const evalExpr = flag('eval', process.env.SHOT_EVAL || '');
const afterEval = Number(flag('after', process.env.SHOT_AFTER || 900));
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const steps = planFile
  ? JSON.parse(fs.readFileSync(planFile, 'utf8')).map((step) => ({
      width: 1440,
      height: 1000,
      delay: 2200,
      after: 700,
      ...step,
      evalSource: step.evalFile ? fs.readFileSync(step.evalFile, 'utf8') : step.eval || '',
    }))
  : [
      {
        url,
        out: outFile,
        width,
        height,
        mobile,
        delay,
        after: afterEval,
        evalSource: evalFile ? fs.readFileSync(evalFile, 'utf8') : evalExpr,
      },
    ];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15000, interval = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时：${lastErr?.message || ''}`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.handlers = new Set();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
        for (const h of this.handlers) h(msg);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }

  waitEvent(method, timeoutMs = 15000) {
    const existing = this.events.find((e) => e.method === method);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handlers.delete(handler);
        reject(new Error(`等待事件超时：${method}`));
      }, timeoutMs);
      const handler = (msg) => {
        if (msg.method === method) {
          clearTimeout(timer);
          this.handlers.delete(handler);
          resolve(msg);
        }
      };
      this.handlers.add(handler);
    });
  }
}

async function main() {
  const profile = path.join(os.tmpdir(), `tm-cdp-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  // 额外 Chrome 参数（例如 --ignore-certificate-errors、--use-fake-device-for-media-stream）
  const extraArgs = String(process.env.CHROME_ARGS || '').split(/\s+/).filter(Boolean);
  const chrome = spawn(
    chromePath,
    [
      ...extraArgs,
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--hide-scrollbars',
      '--mute-audio',
      '--no-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore', detached: false },
  );

  const cleanup = () => {
    try {
      spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* ignore */
    }
  };
  process.on('exit', cleanup);

  try {
    // Chrome 会把实际调试端口写入 profile/DevToolsActivePort
    const debugPort = await waitFor(() => {
      const file = path.join(profile, 'DevToolsActivePort');
      if (!fs.existsSync(file)) return null;
      const first = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0];
      const p = Number(first);
      return Number.isFinite(p) && p > 0 ? p : null;
    }, 20000);
    const version = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      return res.ok ? res.json() : null;
    });
    console.log(`Chrome ${version.Browser}`);

    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', (e) => reject(new Error(`WS 连接失败：${e.message || e.type}`)), { once: true });
    });
    const cdp = new Cdp(ws);

    const consoleErrors = [];
    const failedUrls = [];
    cdp.handlers.add((msg) => {
      if (msg.method === 'Network.responseReceived') {
        const { response, type } = msg.params;
        if (response.status >= 400) failedUrls.push(`${response.status} ${type} ${response.url}`);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        consoleErrors.push(`未捕获异常：${d.exception?.description || d.text}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ')}`);
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        consoleErrors.push(`[${msg.params.entry.source}] ${msg.params.entry.text}`);
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      console.log(`\n—— 第 ${i + 1}/${steps.length} 张：${step.url}`);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: step.width,
        height: step.height,
        deviceScaleFactor: 1,
        mobile: Boolean(step.mobile),
        screenWidth: step.width,
        screenHeight: step.height,
      });
      if (step.mobile) {
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        await cdp.send('Emulation.setUserAgentOverride', {
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
          platform: 'Android',
        });
      }
      await cdp.send('Page.navigate', { url: step.url });
      await cdp.waitEvent('Page.loadEventFired', 20000).catch(() => {});
      await sleep(step.delay ?? 2200);

      if (step.evalSource) {
        const evaled = await cdp.send('Runtime.evaluate', {
          expression: step.evalSource,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true,
        });
        if (evaled.exceptionDetails) {
          console.log(`⚠ ${step.url} 页面脚本执行失败：${evaled.exceptionDetails.text || ''}`);
          process.exitCode = 2;
        } else {
          console.log(`  操作结果：${JSON.stringify(evaled.result?.value ?? null)}`);
        }
        await sleep(step.after ?? 700);
      }

      const info = await cdp.send('Runtime.evaluate', {
        expression: `JSON.stringify({
          title: document.title,
          h1: [...document.querySelectorAll('h1,h2')].slice(0,4).map(e=>e.textContent.trim()),
          textLength: (document.body.innerText||'').length,
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth
        })`,
        returnByValue: true,
      });
      const meta = JSON.parse(info.result.value);
      console.log(
        `  ${meta.title}｜文本 ${meta.textLength} 字｜横向滚动：${meta.scrollWidth > meta.clientWidth ? `有（${meta.scrollWidth}>${meta.clientWidth}）` : '无'}`,
      );

      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.mkdirSync(path.dirname(path.resolve(step.out)), { recursive: true });
      fs.writeFileSync(step.out, Buffer.from(shot.data, 'base64'));
      console.log(`  ✓ ${step.out}（${(fs.statSync(step.out).size / 1024).toFixed(0)} KB, ${step.width}x${step.height}）`);
    }

    if (consoleErrors.length) {
      console.log(`\n⚠ 控制台错误 ${consoleErrors.length} 条：`);
      for (const e of consoleErrors.slice(0, 20)) console.log(`  - ${e}`);
      process.exitCode = 2;
    } else {
      console.log('\n✓ 控制台无 error');
    }
    if (failedUrls.length) {
      console.log(`\n⚠ HTTP 失败请求 ${failedUrls.length} 条：`);
      for (const u of [...new Set(failedUrls)].slice(0, 20)) console.log(`  - ${u}`);
    }
    ws.close();
  } finally {
    cleanup();
    setTimeout(() => {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }, 300);
  }
}

main()
  .then(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  })
  .catch((err) => {
    console.error('截图失败：', err.message);
    setTimeout(() => process.exit(1), 300);
  });
