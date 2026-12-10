/**
 * 鉴权：PIN 哈希、Token、请求校验
 * - PIN 存储：sha256("timemane-pin:" + pin) 的 hex
 * - Token    = HMAC-SHA256(secret, "timemane:" + pinHash) 的 hex
 * - secret   = data/secret.txt（首次启动随机生成 32 字节）
 * - 未设置 PIN 时全部开放
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** PIN → sha256 hex（服务端持久化用） */
export function hashPin(pin) {
  return crypto
    .createHash('sha256')
    .update(`timemane-pin:${String(pin ?? '')}`, 'utf8')
    .digest('hex');
}

/** pinHash + secret → token（HMAC-SHA256 hex） */
export function tokenFor(pinHash, secret) {
  return crypto
    .createHmac('sha256', String(secret || ''))
    .update(`timemane:${String(pinHash || '')}`)
    .digest('hex');
}

/** 从请求头 X-Token 或 query ?token= 提取 token */
export function extractToken(req) {
  const headers = req?.headers || {};
  const header = headers['x-token'] ?? headers['X-Token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  try {
    const url = new URL(String(req?.url || '/'), 'http://localhost');
    const queryToken = url.searchParams.get('token');
    if (queryToken) return queryToken.trim();
  } catch {
    /* 忽略非法 URL */
  }
  return '';
}

/** 恒时字符串比较，长度不同直接返回 false */
function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

/**
 * 创建鉴权实例（绑定到某个 store）
 * @param {{state: object, dataDir: string}} store
 */
export function createAuth(store) {
  const dataDir = store.dataDir;
  const secretPath = path.join(dataDir, 'secret.txt');
  let secret = '';
  /** 最近的失败登录时间戳（滑动 60s 窗口，最多 5 次） */
  const failedAttempts = [];
  const RATE_WINDOW_MS = 60 * 1000;
  const RATE_MAX = 5;

  function ensureSecret() {
    if (secret) return secret;
    try {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (/^[0-9a-f]{32,128}$/i.test(existing)) {
        secret = existing;
        return secret;
      }
    } catch {
      /* 文件不存在或不可读，继续生成 */
    }
    secret = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* 写入失败时仍可用内存 secret（重启后旧 token 失效） */
    }
    return secret;
  }

  /** 是否未启用 PIN（全部开放） */
  function isOpen() {
    return !store.state?.settings?.pinHash;
  }

  // 启动即生成/读取 secret（data/secret.txt），保证 token 在进程生命周期内稳定
  ensureSecret();

  /** 校验请求是否已通过（未启用 PIN 时恒为 true） */
  function verifyRequest(req) {
    if (isOpen()) return true;
    const pinHash = store.state.settings.pinHash;
    const expected = tokenFor(pinHash, ensureSecret());
    const token = extractToken(req);
    return safeEqual(token, expected);
  }

  /**
   * 登录校验（含 5 次/分钟限速）
   * @returns {{ok:true, token:string} | {ok:false, code:string, message:string}}
   */
  function login(pin) {
    if (isOpen()) {
      return { ok: false, code: 'PIN_DISABLED', message: '未启用 PIN 保护' };
    }
    const now = Date.now();
    while (failedAttempts.length && now - failedAttempts[0] > RATE_WINDOW_MS) failedAttempts.shift();
    if (failedAttempts.length >= RATE_MAX) {
      return { ok: false, code: 'RATE_LIMITED', message: 'PIN 尝试过于频繁，请 1 分钟后再试' };
    }
    const pinHash = store.state.settings.pinHash;
    const inputHash = hashPin(pin);
    if (!safeEqual(inputHash, pinHash)) {
      failedAttempts.push(now);
      return { ok: false, code: 'BAD_PIN', message: 'PIN 错误' };
    }
    failedAttempts.length = 0;
    return { ok: true, token: tokenFor(pinHash, ensureSecret()) };
  }

  /**
   * 中间件：校验失败直接返回 401 JSON，返回 boolean 表示是否放行
   */
  function require(req, res) {
    if (verifyRequest(req)) return true;
    const body = JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '需要登录后操作' } });
    try {
      if (!res.headersSent) {
        res.writeHead(401, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        });
      }
      res.end(body);
    } catch {
      /* 连接已断开 */
    }
    return false;
  }

  return {
    isOpen,
    verifyRequest,
    login,
    require,
    ensureSecret,
    /** 当前 PIN 对应的 token（内部/测试用） */
    currentToken() {
      const pinHash = store.state?.settings?.pinHash;
      return pinHash ? tokenFor(pinHash, ensureSecret()) : '';
    },
  };
}
