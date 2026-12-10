/**
 * 零依赖 mDNS（多播 DNS，RFC 6762）应答器
 *
 * 目的：让同一局域网里的电脑/手机用「好记的地址」打开中控台，例如：
 *   http://timemane.local:8787   或   http://timemane.local（本机 80 端口可用时）
 *
 * 只做最小实现：
 * - 监听 UDP 5353 / 多播组 224.0.0.251，应答 `<name>.local` 的 A 记录查询；
 * - 启动、IP 变化、以及每 60 秒主动广播一次，客户端有缓存也能及时更新；
 * - 兼容两类查询：标准 mDNS 查询（来自 5353，回多播）与 RFC 6762 §5.1
 *   「一次性查询」（来自随机端口，回单播到查询源端口，Windows/Android 都走这条）。
 *
 * 不依赖任何第三方库，也不修改系统 hosts —— 纯进程内实现，服务停止即失效。
 */
import dgram from 'node:dgram';

import { getLanIps, getPrimaryLanIp } from './net.js';

/** mDNS 多播地址（IPv4） */
export const MDNS_ADDR = '224.0.0.251';
/** mDNS 端口 */
export const MDNS_PORT = 5353;
/** A 记录默认 TTL（秒）；RFC 6762 建议 120 */
export const MDNS_TTL = 120;
/** 默认主机名（不含 .local 后缀） */
export const MDNS_NAME_DEFAULT = 'timemane';

const DNS_TYPE_A = 1;
const DNS_TYPE_ANY = 255;

/**
 * 规范化 mDNS 主机名：转小写、去掉结尾的 .local / .、校验标签合法性
 * @param {unknown} raw
 * @param {string} [fallback]
 * @returns {string} 合法主机名（不含 .local）
 */
export function normalizeMdnsName(raw, fallback = MDNS_NAME_DEFAULT) {
  let value = String(raw ?? '').trim().toLowerCase();
  value = value.replace(/\.local\.?$/, '').replace(/\.$/, '');
  if (!value || value.length > 253) return fallback;
  const labels = value.split('.');
  if (labels.length > 10) return fallback;
  const valid = labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  return valid ? value : fallback;
}

/**
 * 把 IPv4 字符串转成 4 字节 Buffer（非法返回 null）
 * @param {unknown} ip
 * @returns {Buffer|null}
 */
export function ipv4ToBuffer(ip) {
  const text = String(ip || '').trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return null;
  const parts = text.split('.').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}

/**
 * 编码 DNS 名称（例如 "timemane.local" → 09 74 69 6d 65 6d 61 6e 65 05 6c 6f 63 61 6c 00）
 * @param {string} name
 * @returns {Buffer}
 */
export function encodeDnsName(name) {
  const labels = String(name || '')
    .replace(/\.$/, '')
    .split('.')
    .filter(Boolean);
  const chunks = [];
  for (const label of labels) {
    const buf = Buffer.from(label, 'utf8');
    if (!buf.length || buf.length > 63) throw new Error(`DNS 标签长度非法：${label}`);
    chunks.push(Buffer.from([buf.length]), buf);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

/**
 * 解码 DNS 名称（支持压缩指针），返回 { name, offset } 或 null
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} [depth] 压缩指针递归深度（防恶意循环）
 * @returns {{name:string, offset:number}|null}
 */
export function decodeDnsName(buf, offset, depth = 0) {
  if (depth > 8) return null;
  const labels = [];
  let cursor = Number(offset) || 0;
  let guard = 0;
  while (cursor < buf.length) {
    if ((guard += 1) > 64) return null;
    const length = buf[cursor];
    if (length === 0) {
      return { name: labels.join('.'), offset: cursor + 1 };
    }
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 1 >= buf.length) return null;
      const pointer = ((length & 0x3f) << 8) | buf[cursor + 1];
      if (pointer >= buf.length) return null;
      const followed = decodeDnsName(buf, pointer, depth + 1);
      if (!followed) return null;
      if (followed.name) labels.push(followed.name);
      return { name: labels.join('.'), offset: cursor + 2 };
    }
    if (length & 0xc0) return null; // 未知扩展标签
    if (cursor + 1 + length > buf.length) return null;
    labels.push(buf.subarray(cursor + 1, cursor + 1 + length).toString('utf8'));
    cursor += 1 + length;
  }
  return null;
}

/**
 * 解析 DNS 报文（问题区 + 回答区），用于测试与应答器内部
 * @param {Buffer} msg
 * @returns {null|{id:number, flags:number, qdcount:number, ancount:number, questions:Array, answers:Array}}
 */
export function parseDnsMessage(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 12) return null;
  const id = msg.readUInt16BE(0);
  const flags = msg.readUInt16BE(2);
  const qdcount = msg.readUInt16BE(4);
  const ancount = msg.readUInt16BE(6);
  const nscount = msg.readUInt16BE(8);
  const arcount = msg.readUInt16BE(10);
  if (qdcount > 64 || ancount > 256) return null;

  const questions = [];
  const answers = [];
  let offset = 12;

  for (let index = 0; index < qdcount; index += 1) {
    const decoded = decodeDnsName(msg, offset);
    if (!decoded) return null;
    offset = decoded.offset;
    if (offset + 4 > msg.length) return null;
    questions.push({
      name: decoded.name,
      type: msg.readUInt16BE(offset),
      class: msg.readUInt16BE(offset + 2),
    });
    offset += 4;
  }

  for (let index = 0; index < ancount; index += 1) {
    const decoded = decodeDnsName(msg, offset);
    if (!decoded) return null;
    offset = decoded.offset;
    if (offset + 10 > msg.length) return null;
    const type = msg.readUInt16BE(offset);
    const klass = msg.readUInt16BE(offset + 2);
    const ttl = msg.readUInt32BE(offset + 4);
    const rdlength = msg.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdlength > msg.length) return null;
    const rdata = msg.subarray(offset, offset + rdlength);
    offset += rdlength;
    const record = { name: decoded.name, type, class: klass, ttl, rdata };
    if (type === DNS_TYPE_A && rdlength === 4) record.ip = Array.from(rdata).join('.');
    answers.push(record);
  }

  return { id, flags, qdcount, ancount, nscount, arcount, questions, answers };
}

/**
 * 构造一个只含单条 A 记录的回答报文
 * @param {{name:string, ip:string, id?:number, ttl?:number}} options
 * @returns {Buffer}
 */
export function buildAResponse({ name, ip, id = 0, ttl = MDNS_TTL } = {}) {
  const address = ipv4ToBuffer(ip);
  if (!address) throw new Error(`非法的 IPv4 地址：${ip}`);
  const qname = encodeDnsName(name);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(Number(id) & 0xffff, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1（响应）+ AA=1（权威）
  header.writeUInt16BE(0, 4); // QDCOUNT
  header.writeUInt16BE(1, 6); // ANCOUNT
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(DNS_TYPE_A, 0);
  fixed.writeUInt16BE(0x8001, 2); // CLASS=IN，最高位 cache-flush
  fixed.writeUInt32BE(Math.max(0, Number(ttl) || 0) >>> 0, 4);
  fixed.writeUInt16BE(4, 8);
  return Buffer.concat([header, qname, fixed, address]);
}

/**
 * 创建 mDNS 应答器（创建后需调用 start()）
 *
 * @param {{
 *   name?: string,           // 主机名（不含 .local），默认 timemane
 *   ip?: string,             // 固定广播的地址；默认用主局域网 IP
 *   getIp?: (() => string)|null, // 自定义取 IP 函数（默认 getPrimaryLanIp）
 *   ttl?: number,            // A 记录 TTL 秒，默认 120
 *   port?: number,           // 监听/应答端口，默认 5353（仅测试时改）
 *   announceIntervalMs?: number, // 周期广播间隔，默认 60s
 *   ipCheckIntervalMs?: number,  // IP 变化检查间隔，默认 20s
 *   logger?: (message: string) => void,
 * }} [options]
 */
export function createMdnsResponder({
  name = MDNS_NAME_DEFAULT,
  ip = '',
  getIp = null,
  ttl = MDNS_TTL,
  port = MDNS_PORT,
  announceIntervalMs = 60_000,
  ipCheckIntervalMs = 20_000,
  logger = () => {},
} = {}) {
  const host = `${normalizeMdnsName(name)}.local`;
  const listenPort = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535 ? Number(port) : MDNS_PORT;
  const log = (message) => {
    try {
      logger(message);
    } catch {
      /* 日志失败不影响服务 */
    }
  };

  let socket = null;
  let started = false;
  let closed = false;
  let currentIp = ipv4ToBuffer(ip) ? String(ip) : '';
  let announceTimer = null;
  let ipTimer = null;
  let burstTimers = [];

  function safeLanIps() {
    try {
      return getLanIps();
    } catch {
      return [];
    }
  }

  function safePrimaryIp(prefer) {
    try {
      if (typeof getIp === 'function') return getIp(prefer) || '';
      return getPrimaryLanIp(prefer);
    } catch {
      return '';
    }
  }

  function sendPacket(buf, port, address) {
    if (!socket || closed) return;
    try {
      socket.send(buf, 0, buf.length, port, address, (error) => {
        if (error) log(`发送应答失败：${error.message}`);
      });
    } catch (error) {
      log(`发送应答失败：${error?.message || error}`);
    }
  }

  /** 主动广播一次 A 记录（ttl=0 表示撤销记录） */
  function announce(ttlValue = ttl) {
    if (!started || closed || !currentIp) return;
    let packet;
    try {
      packet = buildAResponse({ name: host, ip: currentIp, id: 0, ttl: ttlValue });
    } catch (error) {
      log(`构造广播报文失败：${error?.message || error}`);
      return;
    }
    sendPacket(packet, listenPort, MDNS_ADDR);
  }

  function handlePacket(msg, rinfo) {
    const parsed = parseDnsMessage(msg);
    if (!parsed) return;

    // 收到的是响应：仅用于同名冲突提示（不处理数据）
    if ((parsed.flags & 0x8000) !== 0) {
      for (const record of parsed.answers) {
        if (
          record.type === DNS_TYPE_A &&
          record.ip &&
          String(record.name || '').toLowerCase() === host &&
          record.ip !== currentIp
        ) {
          log(`发现同名主机 ${host} → ${record.ip}（本机 ${currentIp}），如设备无法打开请改用 IP 访问`);
        }
      }
      return;
    }

    const asked = parsed.questions.some(
      (question) =>
        String(question.name || '').toLowerCase() === host &&
        (question.type === DNS_TYPE_A || question.type === DNS_TYPE_ANY),
    );
    if (!asked) return;

    // 来自 5353 且未要求单播 → 回多播；其余（随机端口的一次性查询 / QU 位）→ 回单播
    const fromMdnsPort = rinfo.port === listenPort;
    const wantsUnicast = !fromMdnsPort || parsed.questions.some((question) => (question.class & 0x8000) !== 0);
    let packet;
    try {
      packet = buildAResponse({
        name: host,
        ip: currentIp,
        id: wantsUnicast ? parsed.id : 0,
        ttl,
      });
    } catch (error) {
      log(`构造应答报文失败：${error?.message || error}`);
      return;
    }
    if (wantsUnicast) sendPacket(packet, rinfo.port, rinfo.address);
    else sendPacket(packet, listenPort, MDNS_ADDR);
  }

  function checkIpChanged() {
    if (!started || closed) return;
    const next = safePrimaryIp(currentIp);
    if (next && next !== '127.0.0.1' && next !== currentIp) {
      currentIp = next;
      announce();
      log(`局域网 IP 已变为 ${currentIp}，已重新广播 ${host}`);
    }
  }

  /** 启动应答器；返回是否成功监听（端口被占用/无局域网 IP 时返回 false，不影响主服务） */
  async function start() {
    if (closed) return false;
    if (started) return true;
    if (!currentIp) currentIp = safePrimaryIp();
    if (!currentIp || currentIp === '127.0.0.1' || !ipv4ToBuffer(currentIp)) {
      log('未检测到局域网 IPv4 地址，跳过 mDNS 广播（请检查网线/WiFi）');
      return false;
    }

    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', (error) => {
      if (closed) return;
      log(`mDNS 套接字错误：${error?.message || error}`);
    });
    socket.on('message', (msg, rinfo) => {
      try {
        handlePacket(msg, rinfo);
      } catch (error) {
        log(`处理 mDNS 查询失败：${error?.message || error}`);
      }
    });

    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          socket.removeListener('error', onError);
          reject(error);
        };
        socket.once('error', onError);
        socket.bind(listenPort, () => {
          socket.removeListener('error', onError);
          resolve();
        });
      });
    } catch (error) {
      log(`无法监听 UDP ${listenPort}（${error?.code || error?.message || error}），mDNS 未启动`);
      try {
        socket.close();
      } catch {
        /* 忽略 */
      }
      socket = null;
      return false;
    }

    try {
      socket.setMulticastTTL(255);
    } catch {
      /* 个别平台不支持，忽略 */
    }
    try {
      socket.setMulticastLoopback(true);
    } catch {
      /* 忽略 */
    }
    for (const address of safeLanIps()) {
      try {
        socket.addMembership(MDNS_ADDR, address);
      } catch (error) {
        log(`加入多播组失败（${address}）：${error?.message || error}`);
      }
    }

    started = true;
    announce();
    burstTimers = [1000, 2000].map((delay) => {
      const timer = setTimeout(() => announce(), delay);
      if (typeof timer.unref === 'function') timer.unref();
      return timer;
    });
    announceTimer = setInterval(() => announce(), Math.max(5_000, Number(announceIntervalMs) || 60_000));
    if (typeof announceTimer.unref === 'function') announceTimer.unref();
    ipTimer = setInterval(checkIpChanged, Math.max(5_000, Number(ipCheckIntervalMs) || 20_000));
    if (typeof ipTimer.unref === 'function') ipTimer.unref();
    log(`已广播 ${host} → ${currentIp}（UDP ${listenPort}）`);
    return true;
  }

  /** 停止广播并关闭套接字（会先发送 TTL=0 的撤销记录） */
  function close() {
    if (closed) return;
    closed = true;
    for (const timer of burstTimers) clearTimeout(timer);
    burstTimers = [];
    if (announceTimer) clearInterval(announceTimer);
    announceTimer = null;
    if (ipTimer) clearInterval(ipTimer);
    ipTimer = null;
    const activeSocket = socket;
    socket = null;
    started = false;
    if (!activeSocket) return;
    try {
      if (currentIp) {
        const goodbye = buildAResponse({ name: host, ip: currentIp, id: 0, ttl: 0 });
        activeSocket.send(goodbye, 0, goodbye.length, listenPort, MDNS_ADDR, () => {
          try {
            activeSocket.close();
          } catch {
            /* 忽略 */
          }
        });
        return;
      }
    } catch {
      /* 忽略，直接关闭 */
    }
    try {
      activeSocket.close();
    } catch {
      /* 忽略 */
    }
  }

  return {
    host,
    get name() {
      return host.replace(/\.local$/, '');
    },
    get ip() {
      return currentIp;
    },
    get started() {
      return started;
    },
    start,
    close,
    announce,
  };
}
