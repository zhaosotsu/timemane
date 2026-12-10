/**
 * SSDP 发现 DLNA MediaRenderer（手写，零依赖）
 * - M-SEARCH 到 239.255.255.250:1900
 * - 同时绑定 0.0.0.0 与每个本地网卡地址（多网卡/虚拟网卡环境更稳）
 * - 超时返回空数组，任何网络错误都吞掉，不允许拖垮进程
 */
import dgram from 'node:dgram';
import net from 'node:net';

import { getLanIps } from '../net.js';

export const SSDP_ADDRESS = '239.255.255.250';
export const SSDP_PORT = 1900;
export const MEDIA_RENDERER_ST = 'urn:schemas-upnp-org:device:MediaRenderer:1';
export const SSDP_ALL_ST = 'ssdp:all';

/** 构造 M-SEARCH 请求报文 */
export function buildMSearch(st = MEDIA_RENDERER_ST, mx = 2) {
  return [
    'M-SEARCH * HTTP/1.1',
    `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
    'MAN: "ssdp:discover"',
    `MX: ${Math.max(1, Math.round(mx))}`,
    `ST: ${st}`,
    'USER-AGENT: TimeMane/1.0 UPnP/1.1',
    '',
    '',
  ].join('\r\n');
}

/**
 * 解析一条 SSDP 响应（兼容多个响应粘连：取第一个带 LOCATION 的 HTTP 200 块）
 * @param {string} text
 * @returns {{location:string, usn:string, st:string, server:string, udn:string, host:string, port:number}|null}
 */
export function parseSsdpResponse(text) {
  const source = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!source) return null;
  // 允许多个响应粘连：按 HTTP/ 起始切块
  const blocks = source
    .split(/(?=^HTTP\/\d\.\d\s+\d{3})/im)
    .map((block) => block.trim())
    .filter(Boolean);
  for (const block of blocks) {
    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    if (!lines.length) continue;
    const statusLine = /^HTTP\/\d\.\d\s+(\d{3})/i.exec(lines[0]);
    if (!statusLine || statusLine[1] !== '200') continue;
    /** @type {Record<string,string>} */
    const headers = {};
    for (let i = 1; i < lines.length; i += 1) {
      const idx = lines[i].indexOf(':');
      if (idx <= 0) continue;
      const key = lines[i].slice(0, idx).trim().toLowerCase();
      const value = lines[i].slice(idx + 1).trim();
      if (!headers[key]) headers[key] = value;
    }
    const location = headers.location;
    if (!location || !/^https?:\/\//i.test(location)) continue;
    let parsed;
    try {
      parsed = new URL(location);
    } catch {
      continue;
    }
    const usn = headers.usn || '';
    return {
      location,
      usn,
      st: headers.st || '',
      server: headers.server || '',
      udn: usn ? usn.split('::')[0].trim() : '',
      host: parsed.hostname || '',
      port: Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80),
    };
  }
  return null;
}

/** socket 绑定地址列表：0.0.0.0 + 每个本地 IPv4 */
function bindAddresses() {
  const list = ['0.0.0.0'];
  for (const ip of getLanIps()) {
    if (net.isIPv4(ip) && !list.includes(ip)) list.push(ip);
  }
  return list;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function sendTo(socket, st, mx) {
  try {
    const message = Buffer.from(buildMSearch(st, mx), 'utf8');
    socket.send(message, 0, message.length, SSDP_PORT, SSDP_ADDRESS, () => {});
  } catch {
    /* 发送失败忽略 */
  }
}

/**
 * SSDP 发现，返回原始响应列表（按 USN/LOCATION 去重）。没有设备返回 []。
 * @param {{timeoutMs?: number, mx?: number, searchAllFallback?: boolean}} [options]
 * @returns {Promise<Array<{location:string,usn:string,st:string,server:string,udn:string,host:string,port:number}>>}
 */
export async function discover({ timeoutMs = 3000, mx = 2, searchAllFallback = true } = {}) {
  const totalMs = Math.max(500, Math.min(15000, Number(timeoutMs) || 3000));
  const sockets = [];
  /** @type {Map<string, object>} */
  const found = new Map();

  function onMessage(message) {
    try {
      const info = parseSsdpResponse(message.toString('utf8'));
      if (!info) return;
      const key = info.usn || info.location;
      if (!found.has(key)) found.set(key, info);
    } catch {
      /* 单条脏数据忽略 */
    }
  }

  for (const address of bindAddresses()) {
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      continue;
    }
    sockets.push(socket);
    socket.on('message', onMessage);
    socket.on('error', () => {
      try {
        socket.close();
      } catch {
        /* 忽略 */
      }
    });
    try {
      socket.bind({ address, port: 0 }, () => {
        if (address !== '0.0.0.0') {
          try {
            socket.setMulticastInterface(address);
          } catch {
            /* 部分虚拟网卡不支持，忽略 */
          }
        }
        try {
          socket.setMulticastTTL(2);
        } catch {
          /* 忽略 */
        }
        sendTo(socket, MEDIA_RENDERER_ST, mx);
      });
    } catch {
      /* bind 失败忽略该网卡 */
    }
  }

  // 0.4s 后重发一次（UDP 可能丢包）
  await sleep(Math.min(400, totalMs / 3));
  for (const socket of sockets) sendTo(socket, MEDIA_RENDERER_ST, mx);

  // 1.2s 仍无应答时发 ssdp:all 兜底
  if (searchAllFallback) {
    await sleep(Math.min(800, totalMs / 3));
    if (found.size === 0) {
      for (const socket of sockets) sendTo(socket, SSDP_ALL_ST, 1);
    }
  }

  // 剩余时间收集响应
  await sleep(Math.max(200, totalMs - Math.min(400, totalMs / 3) - (searchAllFallback ? Math.min(800, totalMs / 3) : 0)));

  for (const socket of sockets) {
    try {
      socket.close();
    } catch {
      /* 忽略 */
    }
  }
  return [...found.values()];
}
