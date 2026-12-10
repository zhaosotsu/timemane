/**
 * 小米云服务客户端（官方 api.io.mi.com）
 *
 * 用途：给「不支持 DLNA」的小爱音箱提供一条云端语音播报通道（MIoT play-text）。
 * - 登录态：用 passToken 换取 sid=xiaomiio 的 serviceToken（2 次 HTTPS）
 * - 请求签名：小米 MIoT 云协议（RC4 + SHA1/SHA256 签名），实现参考 mijiaAPI（GPL-3.0）与 MiService
 * - 本模块只依赖 Node 内置模块，不引入第三方运行时依赖
 *
 * 注意：该通道依赖公网与小米账号令牌，仅作为可选能力，默认关闭。
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const ACCOUNT_BASE = 'https://account.xiaomi.com';
export const CLOUD_BASE = 'https://api.io.mi.com/app';
export const LOGIN_UA =
  'APP/com.xiaomi.mihome APPV/11.3.203 iosPassportSDK/4.2.50 iOS/26.3.1 MK/aVBob25lMTcsMg== DEVT/aVBob25l DEVS/aU9T BRA/QXBwbGU= L/zh_CN';
export const DEFAULT_CLOUD_UA =
  'Android-15-11.0.701-Xiaomi-23046RP50C-OS2.0.212.0.VMYCNXM-A1B2C3D4E5F6-zh_CN-C3D4E5F6A7B8-A1B2C3D4E5F6-SmartHome-MI_APP_STORE-A1B2C3D4E5F6|F6E5D4C3B2A1-0123456789abcdef-64';

/** 请求超时（毫秒） */
export const REQUEST_TIMEOUT_MS = 9000;

export function toBase64(buf) {
  return Buffer.from(buf).toString('base64');
}

export function fromBase64(text) {
  return Buffer.from(String(text || ''), 'base64');
}

/** 生成小米云请求 nonce（base64）：8 字节随机 + 当前分钟数的紧凑大端字节 */
export function genNonce(nowMs = Date.now(), randomBytes = null) {
  const head = randomBytes ? Buffer.from(randomBytes) : crypto.randomBytes(8);
  const part2 = Math.floor(nowMs / 60000);
  const bytes = [];
  let value = part2;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  if (bytes.length === 0) bytes.push(0);
  return toBase64(Buffer.concat([head, Buffer.from(bytes)]));
}

/** signed_nonce = base64(sha256(base64decode(ssecurity) + base64decode(nonce))) */
export function signedNonce(ssecurity, nonce) {
  const digest = crypto
    .createHash('sha256')
    .update(Buffer.concat([fromBase64(ssecurity), fromBase64(nonce)]))
    .digest();
  return toBase64(digest);
}

/**
 * RC4 流（丢弃前 1024 字节密钥流，小米协议约定）
 * @param {Buffer} key
 * @param {Buffer} data
 */
export function rc4Drop1024(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  let i = 0;
  j = 0;
  const total = data.length + 1024;
  const out = Buffer.alloc(data.length);
  for (let k = 0; k < total; k += 1) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    const byte = (k < 1024 ? 0 : data[k - 1024]) ^ s[(s[i] + s[j]) & 0xff];
    if (k >= 1024) out[k - 1024] = byte;
  }
  return out;
}

/** RC4 加密字符串（base64 输出） */
export function encryptRc4(signedNonceB64, text) {
  const key = fromBase64(signedNonceB64);
  return toBase64(rc4Drop1024(key, Buffer.from(String(text ?? ''), 'utf8')));
}

/** 小米云请求签名：base64(sha1(method&uri&k=v...&signed_nonce)) */
export function encSignature(uri, method, signedNonceB64, params) {
  const parts = [String(method || 'POST').toUpperCase(), uri];
  for (const [key, value] of Object.entries(params || {})) parts.push(`${key}=${value}`);
  parts.push(signedNonceB64);
  return toBase64(crypto.createHash('sha1').update(parts.join('&')).digest());
}

/**
 * 按小米云协议加密请求参数
 * @returns {Record<string,string>}
 */
export function encryptParams(uri, method, signedNonceB64, nonce, params, ssecurity) {
  const out = { ...params };
  out.rc4_hash__ = encSignature(uri, method, signedNonceB64, out);
  for (const key of Object.keys(out)) out[key] = encryptRc4(signedNonceB64, out[key]);
  out.signature = encSignature(uri, method, signedNonceB64, out);
  out.ssecurity = ssecurity;
  out._nonce = nonce;
  return out;
}

/** 解析（可能被 RC4/GZIP 加密的）云接口响应 */
export function decryptResponse(ssecurity, nonce, body) {
  const signed = signedNonce(ssecurity, nonce);
  const decrypted = rc4Drop1024(fromBase64(signed), fromBase64(body));
  try {
    return JSON.parse(decrypted.toString('utf8'));
  } catch {
    /* 继续尝试 gzip */
  }
  try {
    return JSON.parse(zlib.gunzipSync(decrypted).toString('utf8'));
  } catch {
    return null;
  }
}

function stripJsonPrefix(text) {
  return text.startsWith('&&&START&&&') ? text.slice('&&&START&&&'.length) : text;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用 passToken 换取指定 sid 的 serviceToken
 * @param {{userId:string|number, passToken:string, sid?:string, deviceId?:string, ua?:string}} options
 * @returns {Promise<{userId:string|number, token:string, ssecurity:string}>}
 */
export async function loginServiceToken({ userId, passToken, sid = 'xiaomiio', deviceId = '', ua = LOGIN_UA } = {}) {
  if (!userId || !passToken) throw new Error('缺少小米账号 userId / passToken');
  const clientDeviceId = deviceId || crypto.randomBytes(8).toString('hex').toUpperCase();
  const res = await fetchWithTimeout(
    `${ACCOUNT_BASE}/pass/serviceLogin?sid=${encodeURIComponent(sid)}&_json=true`,
    {
      headers: {
        'User-Agent': ua,
        Cookie: `sdkVersion=3.9; deviceId=${clientDeviceId}; userId=${userId}; passToken=${passToken}`,
      },
    },
  );
  const raw = stripJsonPrefix(await res.text());
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`小米登录响应无法解析（HTTP ${res.status}）`);
  }
  if (json.code !== 0) {
    throw new Error(`小米登录失败（code=${json.code}${json.desc ? `，${json.desc}` : ''}）`);
  }
  if (!json.location) throw new Error('小米登录响应缺少 location');
  // nonce 是 19 位大整数，必须按字符串参与签名，避免精度丢失
  const nonceMatch = /"nonce":(\d+)/.exec(raw);
  const nonce = nonceMatch ? nonceMatch[1] : String(json.nonce);
  const sign = toBase64(crypto.createHash('sha1').update(`nonce=${nonce}&${json.ssecurity}`).digest());
  const sts = await fetchWithTimeout(
    `${json.location}${json.location.includes('?') ? '&' : '?'}clientSign=${encodeURIComponent(sign)}`,
    { redirect: 'manual', headers: { 'User-Agent': ua } },
  );
  const setCookie = typeof sts.headers.getSetCookie === 'function' ? sts.headers.getSetCookie() : [];
  const token = (setCookie.join(';').match(/serviceToken=([^;]+)/) || [])[1];
  if (!token) throw new Error(`换取 serviceToken 失败（HTTP ${sts.status}）`);
  return { userId: json.userId, token, ssecurity: json.ssecurity };
}

/** 从设备列表中筛出小爱音箱 */
export function isXiaoAiSpeaker(device) {
  if (!device || typeof device !== 'object') return false;
  const model = String(device.model || '');
  const specType = String(device.spec_type || '');
  return model.includes('wifispeaker') || /:device:speaker:/.test(specType);
}

/**
 * 创建云客户端（自动在令牌失效时刷新一次）
 * @param {{account:{userId:string|number, passToken:string, ua?:string}, token?:{serviceToken:string, ssecurity:string}, onToken?:Function}} options
 */
export function createCloudClient({ account, token = null, onToken = null, ua = LOGIN_UA } = {}) {
  if (!account?.userId || !account?.passToken) throw new Error('云客户端需要小米账号凭据');
  let current = token && token.serviceToken && token.ssecurity ? { ...token } : null;
  const userAgent = account.ua || DEFAULT_CLOUD_UA;

  async function refreshToken() {
    const result = await loginServiceToken({ userId: account.userId, passToken: account.passToken, sid: 'xiaomiio', ua });
    current = { serviceToken: result.token, ssecurity: result.ssecurity, savedAt: new Date().toISOString() };
    if (typeof onToken === 'function') {
      try {
        onToken(current);
      } catch {
        /* 忽略持久化异常 */
      }
    }
    return current;
  }

  async function rawRequest(uri, data) {
    if (!current) await refreshToken();
    const nonce = genNonce();
    const signed = signedNonce(current.ssecurity, nonce);
    const payload = encryptParams(uri, 'POST', signed, nonce, { data: JSON.stringify(data ?? {}) }, current.ssecurity);
    const res = await fetchWithTimeout(`${CLOUD_BASE}${uri}`, {
      method: 'POST',
      headers: {
        'User-Agent': userAgent,
        'Content-Type': 'application/x-www-form-urlencoded',
        'miot-accept-encoding': 'GZIP',
        'miot-encrypt-algorithm': 'ENCRYPT-RC4',
        Cookie: [
          `userId=${account.userId}`,
          `serviceToken=${current.serviceToken}`,
          `yetAnotherServiceToken=${current.serviceToken}`,
          'countryCode=CN',
          'locale=zh_CN',
        ].join('; '),
      },
      body: new URLSearchParams(payload).toString(),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = decryptResponse(current.ssecurity, nonce, text);
    }
    if (!json) throw new Error(`小米云响应无法解析（HTTP ${res.status}）`);
    return json;
  }

  async function request(uri, data) {
    let json = await rawRequest(uri, data);
    if (json && json.code === 2) {
      // auth error：刷新令牌后重试一次
      await refreshToken();
      json = await rawRequest(uri, data);
    }
    return json;
  }

  return {
    request,
    refreshToken,
    getToken() {
      return current ? { ...current } : null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 常用云接口封装                                                      */
/* ------------------------------------------------------------------ */

export async function fetchHomes(client) {
  const res = await client.request('/v2/homeroom/gethome_merged', {
    fg: true,
    fetch_share: true,
    fetch_share_dev: true,
    fetch_cariot: true,
    limit: 300,
    app_ver: 7,
    plat_form: 0,
  });
  if (res.code !== 0) throw new Error(`读取家庭列表失败：${res.message || res.code}`);
  return res.result?.homelist || [];
}

export async function fetchHomeDevices(client, home) {
  const devices = [];
  let startDid = '';
  for (let page = 0; page < 10; page += 1) {
    const res = await client.request('/home/home_device_list', {
      home_owner: home.uid,
      home_id: home.id,
      limit: 200,
      start_did: startDid,
      get_split_device: true,
      support_smart_home: true,
      get_cariot_device: true,
      get_third_device: true,
    });
    if (res.code !== 0) throw new Error(`读取设备列表失败：${res.message || res.code}`);
    const list = res.result?.device_info || [];
    devices.push(...list);
    if (!res.result?.has_more || !res.result?.max_did || res.result.max_did === startDid) break;
    startDid = res.result.max_did;
  }
  return devices;
}

/** 读取 MIoT 设备规格（用于解析 play-text 的 siid/aiid） */
export async function fetchMiotSpec(specType, timeoutMs = 8000) {
  const url = `https://miot-spec.org/miot-spec-v2/instance?type=${encodeURIComponent(specType)}`;
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'TimeMane/1.0' } }, timeoutMs);
  if (!res.ok) throw new Error(`读取设备规格失败（HTTP ${res.status}）`);
  return res.json();
}

/**
 * 从 MIoT 规格中解析「播放文本」动作与音量/静音属性
 * @returns {{siid:number, aiid:number, piid:number,
 *            volume:{siid:number, piid:number}|null,
 *            mute:{siid:number, piid:number}|null}|null}
 */
export function resolveTtsActions(spec) {
  const services = Array.isArray(spec?.services) ? spec.services : [];
  const speakerService = services.find((svc) => /:service:intelligent-speaker:/.test(String(svc.type || '')));
  if (!speakerService) return null;
  const actions = Array.isArray(speakerService.actions) ? speakerService.actions : [];
  const playText = actions.find((act) => /:action:play-text:/.test(String(act.type || '')));
  if (!playText) return null;
  const inputPiid = Array.isArray(playText.in) && playText.in.length ? Number(playText.in[0]) : null;
  const properties = Array.isArray(speakerService.properties) ? speakerService.properties : [];
  const textProp = properties.find((prop) => /:property:text-content:/.test(String(prop.type || '')));
  const piid = inputPiid || (textProp ? Number(textProp.iid) : 1);
  let volume = null;
  let mute = null;
  const volumeService = services.find((svc) => /:service:speaker:/.test(String(svc.type || '')));
  const volumeProp = (volumeService?.properties || []).find((prop) => /:property:volume:/.test(String(prop.type || '')));
  if (volumeService && volumeProp) volume = { siid: Number(volumeService.iid), piid: Number(volumeProp.iid) };
  const muteProp = (volumeService?.properties || []).find((prop) => /:property:mute:/.test(String(prop.type || '')));
  if (volumeService && muteProp) mute = { siid: Number(volumeService.iid), piid: Number(muteProp.iid) };
  return {
    siid: Number(speakerService.iid),
    aiid: Number(playText.iid),
    piid: Number(piid),
    volume,
    mute,
  };
}

/** 发送 MIoT 动作（如 play-text） */
export async function runMiotAction(client, { did, siid, aiid, inputs }) {
  const res = await client.request('/miotspec/action', {
    params: { did: String(did), siid: Number(siid), aiid: Number(aiid), in: inputs },
  });
  if (res.code !== 0) {
    throw new Error(`动作下发失败：${res.message || res.code}`);
  }
  const code = res.result?.code;
  if (typeof code === 'number' && code !== 0) {
    throw new Error(`设备执行失败（code=${code}）`);
  }
  return res.result || {};
}

/**
 * 读取 MIoT 属性（如音量/静音）
 * 注意：小米云的 /miotspec/prop/get 与 /miotspec/prop/set 的 params 都必须是「数组」，
 * 传单个对象会被云端判为 data type not valid。
 */
export async function getMiotProperty(client, { did, siid, piid }) {
  const res = await client.request('/miotspec/prop/get', {
    params: [{ did: String(did), siid: Number(siid), piid: Number(piid) }],
  });
  if (res.code !== 0) throw new Error(`属性读取失败：${res.message || res.code}`);
  const item = Array.isArray(res.result) ? res.result[0] : null;
  if (item && typeof item.code === 'number' && item.code !== 0) {
    throw new Error(`属性读取失败（设备 code=${item.code}）`);
  }
  return item ? item.value : null;
}

/** 设置 MIoT 属性（如音量/静音） */
export async function setMiotProperty(client, { did, siid, piid, value }) {
  const res = await client.request('/miotspec/prop/set', {
    params: [{ did: String(did), siid: Number(siid), piid: Number(piid), value }],
  });
  if (res.code !== 0) throw new Error(`属性设置失败：${res.message || res.code}`);
  const item = Array.isArray(res.result) ? res.result[0] : null;
  if (item && typeof item.code === 'number' && item.code !== 0) {
    throw new Error(`属性设置失败（设备 code=${item.code}）`);
  }
  return res.result || {};
}
