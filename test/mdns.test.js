/**
 * mDNS 本地域名单测：报文编解码 + 应答器行为 + 额外端口解析
 * 运行：node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

import {
  buildAResponse,
  createMdnsResponder,
  decodeDnsName,
  encodeDnsName,
  ipv4ToBuffer,
  MDNS_TTL,
  normalizeMdnsName,
  parseDnsMessage,
} from '../src/mdns.js';
import { parseExtraPorts } from '../src/server.js';

/** 构造一条 DNS 查询报文 */
function buildQuery({ name = 'timemane.local', type = 1, klass = 1, id = 0x1234, flags = 0 } = {}) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(1, 4);
  const question = Buffer.alloc(4);
  question.writeUInt16BE(type, 0);
  question.writeUInt16BE(klass, 2);
  return Buffer.concat([header, encodeDnsName(name), question]);
}

/* ------------------------------------------------------------------ */
/* 名称规范化                                                          */
/* ------------------------------------------------------------------ */

test('normalizeMdnsName：转小写、去 .local、拒绝非法字符', () => {
  assert.equal(normalizeMdnsName('Timemane'), 'timemane');
  assert.equal(normalizeMdnsName('timemane.local'), 'timemane');
  assert.equal(normalizeMdnsName('timemane.local.'), 'timemane');
  assert.equal(normalizeMdnsName('  bell.school  '), 'bell.school');
  assert.equal(normalizeMdnsName(''), 'timemane');
  assert.equal(normalizeMdnsName('-bad-'), 'timemane');
  assert.equal(normalizeMdnsName('中文名'), 'timemane');
  assert.equal(normalizeMdnsName('a'.repeat(64)), 'timemane');
  assert.equal(normalizeMdnsName(null, 'bell'), 'bell');
});

/* ------------------------------------------------------------------ */
/* 报文编解码                                                          */
/* ------------------------------------------------------------------ */

test('encodeDnsName：timemane.local 编码正确', () => {
  const encoded = encodeDnsName('timemane.local');
  const expected = Buffer.concat([
    Buffer.from([8]),
    Buffer.from('timemane', 'utf8'),
    Buffer.from([5]),
    Buffer.from('local', 'utf8'),
    Buffer.from([0]),
  ]);
  assert.deepEqual(encoded, expected);
});

test('decodeDnsName：可解普通名称与压缩指针', () => {
  const name = encodeDnsName('timemane.local');
  const plain = Buffer.concat([name, Buffer.from([0, 1, 0, 1])]);
  assert.equal(decodeDnsName(plain, 0).name, 'timemane.local');
  assert.equal(decodeDnsName(plain, 0).offset, name.length);

  const pointed = Buffer.concat([name, Buffer.from([0xc0, 0x00])]);
  assert.equal(decodeDnsName(pointed, name.length).name, 'timemane.local');
  assert.equal(decodeDnsName(pointed, name.length).offset, pointed.length);

  // 恶意自循环指针 / 越界指针应返回 null，而不是无限递归
  assert.equal(decodeDnsName(Buffer.from([0xc0, 0x00]), 0), null);
  assert.equal(decodeDnsName(Buffer.from([0xc0, 0xff]), 0), null);
  assert.equal(decodeDnsName(Buffer.from([0x05, 0x61]), 0), null);
});

test('ipv4ToBuffer：合法/非法地址', () => {
  assert.deepEqual(ipv4ToBuffer('192.168.1.100'), Buffer.from([192, 168, 1, 100]));
  assert.equal(ipv4ToBuffer('256.1.1.1'), null);
  assert.equal(ipv4ToBuffer('timemane.local'), null);
  assert.equal(ipv4ToBuffer(''), null);
});

test('parseDnsMessage：解析查询报文的问题区', () => {
  const packet = buildQuery({ name: 'timemane.local', id: 0xbeef });
  const parsed = parseDnsMessage(packet);
  assert.equal(parsed.id, 0xbeef);
  assert.equal(parsed.qdcount, 1);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].name, 'timemane.local');
  assert.equal(parsed.questions[0].type, 1);
  assert.equal(parsed.questions[0].class, 1);
  assert.equal(parsed.answers.length, 0);
});

test('buildAResponse / parseDnsMessage：回答报文可回读', () => {
  const packet = buildAResponse({ name: 'timemane.local', ip: '192.168.1.100', id: 0x1234, ttl: 120 });
  const parsed = parseDnsMessage(packet);
  assert.equal(parsed.flags & 0x8000, 0x8000); // 响应位
  assert.equal(parsed.ancount, 1);
  assert.equal(parsed.answers.length, 1);
  const answer = parsed.answers[0];
  assert.equal(answer.name, 'timemane.local');
  assert.equal(answer.type, 1);
  assert.equal(answer.class, 0x8001); // IN + cache-flush
  assert.equal(answer.ttl, 120);
  assert.equal(answer.ip, '192.168.1.100');
  assert.equal(parsed.id, 0x1234);
});

test('buildAResponse：TTL 0（撤销）与非法地址', () => {
  const goodbye = buildAResponse({ name: 'timemane.local', ip: '10.0.0.2', ttl: 0 });
  assert.equal(parseDnsMessage(goodbye).answers[0].ttl, 0);
  assert.throws(() => buildAResponse({ name: 'timemane.local', ip: 'not-an-ip' }));
});

test('parseDnsMessage：截断/非法报文返回 null', () => {
  assert.equal(parseDnsMessage(Buffer.from([0, 1, 2])), null);
  const full = buildQuery({});
  assert.equal(parseDnsMessage(full.subarray(0, full.length - 3)), null);
  assert.equal(parseDnsMessage(null), null);
});

/* ------------------------------------------------------------------ */
/* 应答器行为                                                          */
/* ------------------------------------------------------------------ */

test('mDNS 应答器：对一次性查询单播回答 A 记录', async () => {
  const port = 40000 + Math.floor(Math.random() * 15000);
  const responder = createMdnsResponder({ name: 'timemanetest', ip: '192.168.1.99', port });
  const started = await responder.start();
  assert.equal(started, true);
  assert.equal(responder.host, 'timemanetest.local');

  const client = dgram.createSocket('udp4');
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('没有收到 mDNS 应答')), 2000);
      client.on('message', (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      client.bind(0, '127.0.0.1', () => {
        client.send(buildQuery({ name: 'timemanetest.local' }), port, '127.0.0.1');
      });
    });
    const parsed = parseDnsMessage(reply);
    assert.equal(parsed.answers.length, 1);
    assert.equal(parsed.answers[0].name.toLowerCase(), 'timemanetest.local');
    assert.equal(parsed.answers[0].ip, '192.168.1.99');
    assert.equal(parsed.answers[0].ttl, MDNS_TTL);
  } finally {
    responder.close();
    client.close();
  }
});

test('mDNS 应答器：不回答其它主机名的查询', async () => {
  const port = 40000 + Math.floor(Math.random() * 15000);
  const responder = createMdnsResponder({ name: 'timemaneother', ip: '192.168.1.98', port });
  const started = await responder.start();
  assert.equal(started, true);

  const client = dgram.createSocket('udp4');
  try {
    const answered = await new Promise((resolve) => {
      client.on('message', () => resolve(true));
      client.bind(0, '127.0.0.1', () => {
        client.send(buildQuery({ name: 'some-other-host.local' }), port, '127.0.0.1');
      });
      setTimeout(() => resolve(false), 500);
    });
    assert.equal(answered, false);
  } finally {
    responder.close();
    client.close();
  }
});

test('mDNS 应答器：重复 start / close 幂等', async () => {
  const responder = createMdnsResponder({ name: 'timemaneidem', ip: '192.168.1.97', port: 40000 + Math.floor(Math.random() * 15000) });
  assert.equal(await responder.start(), true);
  assert.equal(await responder.start(), true);
  responder.close();
  responder.close();
  assert.equal(responder.started, false);
});

/* ------------------------------------------------------------------ */
/* 额外端口解析                                                        */
/* ------------------------------------------------------------------ */

test('parseExtraPorts：默认 80、可关闭、可自定义、过滤非法值', () => {
  assert.deepEqual(parseExtraPorts(undefined, 8787), [80]);
  assert.deepEqual(parseExtraPorts('0', 8787), []);
  assert.deepEqual(parseExtraPorts('off', 8787), []);
  assert.deepEqual(parseExtraPorts('8080, 8081', 8787), [8080, 8081]);
  assert.deepEqual(parseExtraPorts('8080,abc,-1,70000', 8787), [8080]);
  assert.deepEqual(parseExtraPorts('80,8787', 8787), [80]);
  assert.deepEqual(parseExtraPorts('   ', 8787), []);
});
