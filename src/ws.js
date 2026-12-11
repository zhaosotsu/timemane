/**
 * 极简 WebSocket 服务端实现（零依赖）
 * - 只实现 RFC6455 必需部分：握手、text/binary、分片、ping/pong、close
 * - 面向本项目用途（实时喊话音频转发），不追求完整扩展（不支持 permessage-deflate）
 * - 发送有背压保护：音频帧在 socket 写缓冲过大时丢弃，避免内存膨胀
 *
 * 用法：
 *   const { acceptWebSocket } = createWebSocketServer();
 *   httpServer.on('upgrade', (req, socket, head) => {
 *     const conn = acceptWebSocket(req, socket, head); // 非 WS 请求返回 null
 *     conn.onBinary((buf) => ...);
 *   });
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

const MAX_PAYLOAD = 2 * 1024 * 1024; // 单帧上限（本项目音频帧仅几 KB）
const MAX_BUFFERED = 2 * 1024 * 1024; // 发送缓冲上限，超过则丢弃音频帧
const PING_INTERVAL_MS = 25000;
const PONG_TIMEOUT_MS = 60000;

/**
 * 编码一个服务端 → 客户端的帧（服务端帧不掩码）
 * @param {number} opcode
 * @param {Buffer} payload
 * @returns {Buffer}
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
    header.writeUInt32BE(length >>> 0, 6);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, data]);
}

/**
 * WebSocket 连接：包装一个已升级的 socket
 */
export class WsConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {Buffer} [head] 握手后剩余的字节
   * @param {{maxPayload?:number}} [options]
   */
  constructor(socket, head = Buffer.alloc(0), { maxPayload = MAX_PAYLOAD } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.closed = false;
    this.buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.fragmentSize = 0;
    this.lastPongAt = Date.now();
    this.pingTimer = null;

    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', () => this.#teardown());
    socket.on('close', () => this.#teardown());

    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      if (Date.now() - this.lastPongAt > PONG_TIMEOUT_MS) {
        this.terminate();
        return;
      }
      this.sendFrame(OP_PING);
    }, PING_INTERVAL_MS);
    if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref();
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  /** 发送文本消息 */
  sendText(text) {
    return this.sendFrame(OP_TEXT, Buffer.from(String(text), 'utf8'));
  }

  /** 发送 JSON */
  sendJson(value) {
    return this.sendText(JSON.stringify(value));
  }

  /** 发送二进制数据（音频帧） */
  sendBinary(buffer) {
    return this.sendFrame(OP_BINARY, buffer);
  }

  /**
   * 底层发送；返回 false 表示因背压被丢弃或连接已关闭
   * @param {number} opcode
   * @param {Buffer} [payload]
   */
  sendFrame(opcode, payload = Buffer.alloc(0)) {
    if (this.closed || !this.socket.writable) return false;
    // 音频帧在拥塞时直接丢弃，保证控制消息不被堵死
    if (opcode === OP_BINARY && this.bufferedAmount > MAX_BUFFERED) return false;
    try {
      this.socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      this.#teardown();
      return false;
    }
  }

  /** 主动关闭连接 */
  close(code = 1000, reason = '') {
    if (this.closed) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2, 'utf8');
    this.sendFrame(OP_CLOSE, body);
    // 给对端一点时间回 close 帧
    setTimeout(() => this.terminate(), 200).unref?.();
  }

  /** 立即断开 */
  terminate() {
    this.#teardown();
    try {
      this.socket.destroy();
    } catch {
      /* 忽略 */
    }
  }

  #onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length > this.maxPayload + 14) {
      this.close(1009, 'payload too large');
      this.terminate();
      return;
    }
    while (this.#readFrame()) {
      /* 继续解析 */
    }
  }

  /** 解析一个完整帧；返回 false 表示数据不足 */
  #readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return false;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return false;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return false;
      const high = buf.readUInt32BE(2);
      const low = buf.readUInt32BE(6);
      length = high * 2 ** 32 + low;
      offset = 10;
    }
    if (length > this.maxPayload) {
      this.close(1009, 'payload too large');
      this.terminate();
      return false;
    }
    // 客户端帧必须掩码
    if (!masked) {
      this.close(1002, 'unmasked client frame');
      this.terminate();
      return false;
    }
    if (buf.length < offset + 4 + length) return false;
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) payload[i] = buf[offset + i] ^ mask[i & 3];
    this.buffer = buf.subarray(offset + length);
    this.lastPongAt = Date.now();

    if (opcode === OP_PING) {
      this.sendFrame(OP_PONG, payload);
      return true;
    }
    if (opcode === OP_PONG) {
      return true;
    }
    if (opcode === OP_CLOSE) {
      if (!this.closed) {
        this.sendFrame(OP_CLOSE, payload.subarray(0, 2));
        this.#teardown();
        setTimeout(() => {
          try {
            this.socket.end();
          } catch {
            /* 忽略 */
          }
        }, 30).unref?.();
      }
      return false;
    }
    if (opcode === OP_CONT) {
      if (!this.fragmentOpcode) return false; // 协议错误，忽略
      this.fragments.push(payload);
      this.fragmentSize += payload.length;
      if (!fin) return true;
      const whole = Buffer.concat(this.fragments, this.fragmentSize);
      const messageOpcode = this.fragmentOpcode;
      this.fragments = [];
      this.fragmentSize = 0;
      this.fragmentOpcode = 0;
      this.#dispatch(messageOpcode, whole);
      return true;
    }
    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (!fin) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentSize = payload.length;
        return true;
      }
      this.#dispatch(opcode, payload);
      return true;
    }
    // 未知 opcode：忽略
    return true;
  }

  #dispatch(opcode, payload) {
    try {
      if (opcode === OP_TEXT) this.emit('message', payload.toString('utf8'), false);
      else this.emit('binary', payload);
    } catch (error) {
      this.emit('error', error);
    }
  }

  #teardown() {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    try {
      this.emit('close');
    } catch {
      /* 忽略监听器异常 */
    }
    this.removeAllListeners();
  }
}

/** 返回 101 握手的 accept 值；非法握手返回空字符串 */
export function computeAccept(key) {
  if (!key || typeof key !== 'string') return '';
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/**
 * 写入 HTTP 错误响应并断开（用于握手鉴权失败）
 * @param {import('node:net').Socket} socket
 * @param {number} status
 * @param {string} message
 */
export function rejectUpgrade(socket, status = 400, message = 'Bad Request') {
  try {
    const code = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST';
    const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Request';
    const body = JSON.stringify({ error: { code, message } });
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'Connection: close\r\n'
      + 'Content-Type: application/json; charset=utf-8\r\n'
      + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`
      + body,
    );
  } catch {
    /* 忽略 */
  }
  setTimeout(() => {
    try {
      socket.destroy();
    } catch {
      /* 忽略 */
    }
  }, 30).unref?.();
}

/**
 * 完成 WebSocket 握手，返回连接对象；不是合法 WS 请求则返回 null（不写响应）
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:net').Socket} socket
 * @param {Buffer} head
 * @returns {WsConnection|null}
 */
export function acceptWebSocket(req, socket, head = Buffer.alloc(0)) {
  const upgrade = String(req.headers?.upgrade || '').toLowerCase();
  const key = req.headers?.['sec-websocket-key'];
  if (upgrade !== 'websocket' || !key) return null;
  if (String(req.headers?.['sec-websocket-version'] || '') !== '13') {
    rejectUpgrade(socket, 400, '仅支持 WebSocket 协议版本 13');
    return null;
  }
  const accept = computeAccept(key);
  if (!accept) return null;
  try {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  } catch {
    return null;
  }
  return new WsConnection(socket, head);
}
