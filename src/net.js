/**
 * 网络工具：局域网 IP 探测、内网判断、简单 HTTP 文本请求。
 * 全部基于 node:* 内置模块（HTTP 使用内置 fetch）。
 */
import os from 'node:os';

/**
 * 列出本机全部非回环 IPv4 地址（多网卡、虚拟网卡都会包含）
 * @returns {string[]}
 */
export function getLanIps() {
  const result = [];
  let interfaces = {};
  try {
    interfaces = os.networkInterfaces();
  } catch {
    interfaces = {};
  }
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] || []) {
      if (!info) continue;
      const family = info.family;
      if (family !== 'IPv4' && family !== 4) continue;
      if (info.internal) continue;
      const ip = info.address;
      if (!ip || result.includes(ip)) continue;
      result.push(ip);
    }
  }
  return result;
}

/** IPv4 是否属于内网/私有地址 */
export function isPrivateIp(ip) {
  const value = String(ip || '').trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false;
  const parts = value.split('.').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/** 地址优先级：数值越小越优先（192.168 > 10 > 172.16-31 > 其他 > 回环） */
function ipRank(ip) {
  if (/^127\./.test(ip)) return 9;
  if (/^192\.168\./.test(ip)) return 0;
  if (/^10\./.test(ip)) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  if (/^169\.254\./.test(ip)) return 8;
  return 5;
}

/**
 * 取主局域网 IP（用于给手机/DLNA 音箱生成访问地址）
 * @param {string} [prefer] 期望优先使用的地址（若存在）
 * @returns {string} 找不到局域网地址时回退 127.0.0.1
 */
export function getPrimaryLanIp(prefer) {
  const ips = getLanIps();
  if (prefer && ips.includes(prefer)) return prefer;
  const sorted = [...ips].sort((a, b) => ipRank(a) - ipRank(b) || a.localeCompare(b));
  return sorted[0] || '127.0.0.1';
}

/**
 * 发起 HTTP 请求并把响应体读成文本。
 * @param {string} url
 * @param {{timeoutMs?:number, method?:string, headers?:Record<string,string>, body?:any}} [options]
 * @returns {Promise<{ok:boolean, status:number, statusText:string, headers:Headers, text:string}>}
 */
export async function httpText(url, { timeoutMs = 3000, method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(url, {
    method,
    headers,
    body,
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(200, Number(timeoutMs) || 3000)),
  });
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText || '',
    headers: response.headers,
    text,
  };
}
