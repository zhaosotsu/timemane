/**
 * 小爱音箱「MiNA 云 TTS」通道（比 MIoT play-text 更可靠）
 *
 * 背景：部分小爱音箱（OH2 / LX04 等）的 MIoT `play-text` 动作在某些固件上
 * 会被设备当成「播放」类意图执行（表现为到点开始放歌、也不念文字）。
 * 小米自家 MiHome / MiGPT / MiService 用的其实是 MiNA 接口：
 *   POST https://api2.mina.mi.com/remote/ubus
 *   method=text_to_speech, path=mibrain, message={"text":"..."}
 * 该接口需要 micoapi 服务的 serviceToken（用账号 passToken 换取），与 MIoT 的令牌不是同一个。
 *
 * 本模块只用 Node 内置 fetch，不引入第三方依赖。
 * 令牌与设备映射保存在 data/xiaomi-tts.json 的 `mina` 字段里（由 tts.js 负责持久化）。
 */

import crypto from 'node:crypto';

export const ACCOUNT_BASE = 'https://account.xiaomi.com';
export const MINA_BASE = 'https://api2.mina.mi.com';

export const UA_LOGIN = 'APP/com.xiaomi.mihome APPV/11.3.203 iosPassportSDK/4.2.50 iOS/26.3.1 MK/aVBob25lMTcsMg== DEVT/aVBob25l DEVS/aU9T BRA/QXBwbGU= L/zh_CN';
export const UA_MINA = 'MiHome/6.0.103 (com.xiaomi.mihome; build:6.0.103.1; iOS 14.4.0) Alamofire/6.0.103 MICO/iOSApp/appStore/6.0.103';

const REQUEST_TIMEOUT_MS = 8000;

/** 解析小米账号接口返回的 JSON（去掉 &&&START&&& 前缀；nonce 是超过 2^53 的整数，必须保留原样） */
export function parseAccountJson(text) {
  const raw = String(text || '').replace(/^&&&START&&&/, '');
  // JSON.parse 会把 19 位整数转成双精度浮点而丢精度，导致 clientSign 签名错误
  return JSON.parse(raw.replace(/"nonce":(\d{10,})/g, '"nonce":"$1"'));
}

/** 把 Set-Cookie 头解析成简单对象（同名取最后一个） */
export function parseSetCookies(getSetCookie) {
  const out = {};
  const list = typeof getSetCookie === 'function' ? getSetCookie() : [];
  for (const item of list) {
    const first = String(item).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) out[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
  return out;
}

/** 生成请求用的 Cookie 头 */
export function cookieHeader(pairs) {
  return Object.entries(pairs)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join('; ');
}

/** 小米接口要求的 requestId：app_ios_ + 30 位随机字母数字 */
export function newRequestId() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = 'app_ios_';
  for (let index = 0; index < 30; index += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function randomDeviceId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let index = 0; index < 16; index += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

/** 提取 MiNA 设备列表里有用的字段 */
export function normalizeMinaDevices(list) {
  const devices = [];
  for (const item of Array.isArray(list) ? list : []) {
    const deviceID = typeof item?.deviceID === 'string' ? item.deviceID : '';
    const miotDID = item?.miotDID === undefined || item?.miotDID === null ? '' : String(item.miotDID);
    if (!deviceID || !miotDID) continue;
    devices.push({
      deviceID,
      miotDID,
      hardware: typeof item.hardware === 'string' ? item.hardware : '',
      name: typeof item.name === 'string' ? item.name : deviceID,
      online: item.presence === 'online' || item.presence === '1',
    });
  }
  return devices;
}

/**
 * 创建 MiNA 服务
 * @param {{config: object, saveConfig?: Function, logger?: Console, fetchImpl?: Function}} options
 *   config 为 normalizeConfig 后的完整配置；登录成功后会把 micoapi 令牌写回 config.mina 并调用 saveConfig(config) 持久化
 */
export function createMinaService({ config, saveConfig = null, logger = console, fetchImpl = globalThis.fetch } = {}) {
  if (!config) throw new Error('缺少小米账号配置');
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境没有 fetch');

  let cachedDevices = null;
  let loginPromise = null;

  function minaToken() {
    return config.mina && typeof config.mina === 'object' ? config.mina : null;
  }

  async function fetchJson(url, options = {}) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
      const response = await fetchImpl(url, { ...options, signal: controller ? controller.signal : undefined });
      const text = await response.text();
      return { response, text };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 用账号 passToken 换 micoapi 的 serviceToken（只在第一次或过期时执行） */
  async function login(force = false) {
    if (!force && minaToken()?.serviceToken) return minaToken();
    if (loginPromise) return loginPromise;
    loginPromise = (async () => {
      const account = config.account || {};
      if (!account.userId || !account.passToken) {
        throw new Error('小米账号凭据不完整，无法登录 MiNA 服务');
      }
      const deviceId = minaToken()?.deviceId || randomDeviceId();
      const loginJar = {
        sdkVersion: '3.9',
        deviceId,
        userId: account.userId,
        passToken: account.passToken,
      };
      const loginRes = await fetchJson(`${ACCOUNT_BASE}/pass/serviceLogin?sid=micoapi&_json=true`, {
        headers: { 'User-Agent': UA_LOGIN, Cookie: cookieHeader(loginJar) },
      });
      const login = parseAccountJson(loginRes.text);
      if (login.code !== 0 || !login.location) {
        throw new Error(`MiNA 登录失败：${login.description || login.code || 'unknown'}`);
      }
      Object.assign(loginJar, parseSetCookies(loginRes.response.headers.getSetCookie?.bind(loginRes.response.headers)));
      const clientSign = crypto.createHash('sha1').update(`nonce=${login.nonce}&${login.ssecurity}`).digest('base64');
      const tokenRes = await fetchJson(`${login.location}&clientSign=${encodeURIComponent(clientSign)}`, {
        headers: { 'User-Agent': UA_LOGIN, Cookie: cookieHeader(loginJar) },
        redirect: 'manual',
      });
      const tokenCookies = parseSetCookies(tokenRes.response.headers.getSetCookie?.bind(tokenRes.response.headers));
      const serviceToken = tokenCookies.serviceToken || '';
      if (!serviceToken) {
        throw new Error('MiNA 登录失败：没有拿到 serviceToken');
      }
      config.mina = {
        deviceId,
        userId: String(tokenCookies.userId || loginJar.userId || account.userId),
        serviceToken,
        savedAt: new Date().toISOString(),
        devices: minaToken()?.devices || [],
      };
      if (typeof saveConfig === 'function') {
        try {
          saveConfig(config);
        } catch (error) {
          logger.warn?.('[TimeMane] 保存 MiNA 令牌失败：', error?.message || error);
        }
      }
      cachedDevices = null;
      return config.mina;
    })();
    try {
      return await loginPromise;
    } finally {
      loginPromise = null;
    }
  }

  function currentCookie() {
    const token = minaToken();
    const serviceToken = token?.serviceToken || '';
    if (!serviceToken) throw new Error('MiNA 尚未登录');
    return cookieHeader({ userId: token.userId, serviceToken });
  }

  /** 调 MiNA 接口（GET 时 requestId 放 query；POST 时放表单） */
  async function minaRequest(uri, data = null, retried = false) {
    await login();
    const url = data ? `${MINA_BASE}${uri}` : `${MINA_BASE}${uri}${uri.includes('?') ? '&' : '?'}requestId=${newRequestId()}`;
    const body = data ? new URLSearchParams({ ...data, requestId: newRequestId() }).toString() : undefined;
    const { response, text } = await fetchJson(url, {
      method: data ? 'POST' : 'GET',
      headers: {
        'User-Agent': UA_MINA,
        Cookie: currentCookie(),
        ...(data ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body,
    });
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`MiNA 返回异常（HTTP ${response.status}）`);
    }
    // 令牌过期：重新登录一次再试
    if ((json.code === 401 || String(json.message || '').toLowerCase().includes('auth')) && !retried) {
      await login(true);
      return minaRequest(uri, data, true);
    }
    return json;
  }

  async function ubus(deviceID, method, path, message) {
    const json = await minaRequest('/remote/ubus', {
      deviceId: deviceID,
      message: JSON.stringify(message),
      method,
      path,
    });
    if (json.code !== 0 || (json.data && typeof json.data.code === 'number' && json.data.code !== 0)) {
      throw new Error(`MiNA 指令失败：${json.message || json.code}`);
    }
    return json;
  }

  /** 拉取设备列表（deviceID ↔ miotDID 映射），并写回配置 */
  async function refreshDevices() {
    const json = await minaRequest('/admin/v2/device_list?master=0');
    if (json.code !== 0) throw new Error(`MiNA 设备列表失败：${json.message || json.code}`);
    cachedDevices = normalizeMinaDevices(json.data);
    const token = minaToken();
    if (token) {
      token.devices = cachedDevices;
      if (typeof saveConfig === 'function') {
        try {
          saveConfig(config);
        } catch (error) {
          logger.warn?.('[TimeMane] 保存 MiNA 设备列表失败：', error?.message || error);
        }
      }
    }
    return cachedDevices;
  }

  async function devices() {
    if (cachedDevices) return cachedDevices;
    const saved = minaToken()?.devices;
    if (Array.isArray(saved) && saved.length) {
      cachedDevices = normalizeMinaDevices(saved.map((item) => ({ ...item, presence: item.online ? '1' : '0' })));
      if (cachedDevices.length) return cachedDevices;
    }
    return refreshDevices();
  }

  function findDevice(miotDid) {
    const text = String(miotDid ?? '');
    return (cachedDevices || []).find((device) => device.miotDID === text) || null;
  }

  /** 让指定设备播报一句话 */
  async function textToSpeech(deviceID, text) {
    const content = String(text || '').trim();
    if (!content) throw new Error('播报内容不能为空');
    if (!deviceID) throw new Error('缺少 MiNA deviceID');
    await ubus(deviceID, 'text_to_speech', 'mibrain', { text: content.slice(0, 120) });
    return true;
  }

  /** 停止设备当前正在播放的内容（音乐/上一句播报） */
  async function stop(deviceID) {
    if (!deviceID) return false;
    await ubus(deviceID, 'player_play_operation', 'mediaplayer', { action: 'stop', media: 'app_ios' });
    return true;
  }

  /** 设置设备媒体音量（0-100） */
  async function setVolume(deviceID, volume) {
    const value = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
    await ubus(deviceID, 'player_set_volume', 'mediaplayer', { volume: value, media: 'app_ios' });
    return true;
  }

  return {
    login,
    refreshDevices,
    devices,
    findDevice,
    textToSpeech,
    stop,
    setVolume,
  };
}
