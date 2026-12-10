/**
 * DLNA/UPnP 纯单测：SSDP 响应解析、设备描述解析、SOAP 构造/错误解析、DIDL 元数据、
 * 以及 createDlnaClient 的重试流程（本地假设备，不依赖真实网络）。
 * 运行：node --test test/dlna.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { parseSsdpResponse } from '../src/player/ssdp.js';
import {
  buildDidlMetadata,
  buildSoapEnvelope,
  fetchDescription,
  parseSoapError,
} from '../src/player/upnp.js';
import { createDlnaClient } from '../src/player/dlna.js';

/* ------------------------------------------------------------------ */
/* 假设备（本地 HTTP 服务）                                             */
/* ------------------------------------------------------------------ */

const DEVICE_XML = `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    <friendlyName>小爱音箱Pro</friendlyName>
    <manufacturer>Xiaomi</manufacturer>
    <modelName>LX06</modelName>
    <UDN>uuid:12345678-1234-1234-1234-1234567890ab</UDN>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>
        <SCPDURL>/AVTransport/scpd.xml</SCPDURL>
        <controlURL>/AVTransport/control</controlURL>
        <eventSubURL>/AVTransport/event</eventSubURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:RenderingControl</serviceId>
        <SCPDURL>RenderingControl/scpd.xml</SCPDURL>
        <controlURL>RenderingControl/control</controlURL>
        <eventSubURL>RenderingControl/event</eventSubURL>
      </service>
    </serviceList>
  </device>
</root>`;

const NO_SERVICE_XML = `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <device>
    <deviceType>urn:schemas-upnp-org:device:Basic:1</deviceType>
    <friendlyName>普通设备</friendlyName>
    <UDN>uuid:basic-device</UDN>
  </device>
</root>`;

/** @type {http.Server} */
let deviceServer;
let deviceBase = '';
let playCalls = 0;
let setUriCalls = 0;
let failPlayRemaining = 0;

function startDeviceServer() {
  return new Promise((resolve) => {
    deviceServer = http.createServer((req, res) => {
      const urlPath = new URL(req.url || '/', 'http://localhost').pathname;
      if (req.method === 'GET' && (urlPath === '/description.xml' || urlPath === '/')) {
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end(DEVICE_XML);
        return;
      }
      if (req.method === 'GET' && urlPath === '/nodevice.xml') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(NO_SERVICE_XML);
        return;
      }
      if (req.method === 'POST' && (urlPath === '/AVTransport/control' || urlPath === '/RenderingControl/control')) {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          const action = /#([A-Za-z]+)"?$/.exec(String(req.headers.soapaction || ''))?.[1] || '';
          if (action === 'SetAVTransportURI') {
            setUriCalls += 1;
            res.writeHead(200, { 'Content-Type': 'text/xml' });
            res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:SetAVTransportURIResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/></s:Body></s:Envelope>');
            return;
          }
          if (action === 'Play') {
            playCalls += 1;
            if (failPlayRemaining > 0) {
              failPlayRemaining -= 1;
              res.writeHead(500, { 'Content-Type': 'text/xml' });
              res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>701</errorCode><errorDescription>Transition not available</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>');
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/xml' });
            res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:PlayResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/></s:Body></s:Envelope>');
            return;
          }
          if (action === 'GetTransportInfo') {
            res.writeHead(200, { 'Content-Type': 'text/xml' });
            res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetTransportInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><CurrentTransportState>STOPPED</CurrentTransportState></u:GetTransportInfoResponse></s:Body></s:Envelope>');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:Response xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"/></s:Body></s:Envelope>');
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    deviceServer.listen(0, '127.0.0.1', () => {
      const address = deviceServer.address();
      deviceBase = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

function stopDeviceServer() {
  return new Promise((resolve) => {
    if (!deviceServer) {
      resolve();
      return;
    }
    deviceServer.close(() => resolve());
    deviceServer.closeAllConnections?.();
  });
}

test.before(startDeviceServer);
test.after(stopDeviceServer);

/* ------------------------------------------------------------------ */
/* SSDP 解析                                                            */
/* ------------------------------------------------------------------ */

test('parseSsdpResponse 解析真实 SSDP 响应', () => {
  const raw = [
    'HTTP/1.1 200 OK',
    'CACHE-CONTROL: max-age = 1800',
    'EXT:',
    'LOCATION: http://192.168.1.20:9999/description.xml',
    'SERVER: Linux/3.14.0 UPnP/1.0 ShangHai/1.0',
    'ST: urn:schemas-upnp-org:device:MediaRenderer:1',
    'USN: uuid:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee::urn:schemas-upnp-org:device:MediaRenderer:1',
    'X-User-Agent: redsonic',
    '',
  ].join('\r\n');
  const parsed = parseSsdpResponse(raw);
  assert.ok(parsed);
  assert.equal(parsed.location, 'http://192.168.1.20:9999/description.xml');
  assert.equal(parsed.st, 'urn:schemas-upnp-org:device:MediaRenderer:1');
  assert.equal(parsed.udn, 'uuid:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(parsed.host, '192.168.1.20');
  assert.equal(parsed.port, 9999);
  assert.match(parsed.server, /Linux/);
});

test('parseSsdpResponse 忽略非法/无关响应', () => {
  assert.equal(parseSsdpResponse(''), null);
  assert.equal(parseSsdpResponse('hello world'), null);
  assert.equal(parseSsdpResponse('HTTP/1.1 404 Not Found\r\nST: ssdp:all\r\n\r\n'), null);
  // 没有 LOCATION
  assert.equal(parseSsdpResponse('HTTP/1.1 200 OK\r\nST: ssdp:all\r\nUSN: uuid:x\r\n\r\n'), null);
  // 多个响应粘连：返回第一个有效块
  const two = [
    'HTTP/1.1 200 OK',
    'LOCATION: http://192.168.1.21:8080/desc.xml',
    'USN: uuid:first',
    'ST: urn:schemas-upnp-org:device:MediaRenderer:1',
    '',
    'HTTP/1.1 200 OK',
    'LOCATION: http://192.168.1.22:9999/desc.xml',
    'USN: uuid:second',
    '',
  ].join('\r\n');
  const parsed = parseSsdpResponse(two);
  assert.equal(parsed.udn, 'uuid:first');
  assert.equal(parsed.port, 8080);
});

/* ------------------------------------------------------------------ */
/* 设备描述解析                                                         */
/* ------------------------------------------------------------------ */

test('fetchDescription 解析设备信息与相对 controlURL', async () => {
  const description = await fetchDescription(`${deviceBase}/description.xml`);
  assert.equal(description.friendlyName, '小爱音箱Pro');
  assert.equal(description.modelName, 'LX06');
  assert.equal(description.udn, 'uuid:12345678-1234-1234-1234-1234567890ab');
  assert.equal(description.deviceType, 'urn:schemas-upnp-org:device:MediaRenderer:1');
  assert.ok(description.avTransport);
  assert.equal(description.avTransport.serviceType, 'urn:schemas-upnp-org:service:AVTransport:1');
  assert.equal(description.avTransport.controlURL, `${deviceBase}/AVTransport/control`);
  assert.ok(description.renderingControl);
  // 相对路径 controlURL 应解析为绝对地址
  assert.equal(description.renderingControl.controlURL, `${deviceBase}/RenderingControl/control`);
});

test('fetchDescription：没有 AVTransport 的设备字段为 null', async () => {
  const description = await fetchDescription(`${deviceBase}/nodevice.xml`);
  assert.equal(description.friendlyName, '普通设备');
  assert.equal(description.avTransport, null);
  assert.equal(description.renderingControl, null);
});

test('fetchDescription：HTTP 404 / 非法地址会报错', async () => {
  await assert.rejects(() => fetchDescription(`${deviceBase}/not-exist.xml`, { timeoutMs: 2000 }));
  await assert.rejects(() => fetchDescription('not-a-url'));
});

/* ------------------------------------------------------------------ */
/* SOAP / DIDL                                                          */
/* ------------------------------------------------------------------ */

test('buildSoapEnvelope 生成正确命名空间并转义参数', () => {
  const xml = buildSoapEnvelope('urn:schemas-upnp-org:service:AVTransport:1', 'SetAVTransportURI', {
    InstanceID: 0,
    CurrentURI: 'http://192.168.1.20:8787/audio/builtin/builtin-class.mp3?x=1&y=2',
    CurrentURIMetaData: '<DIDL-Lite><item id="0"/></DIDL-Lite>',
  });
  assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
  assert.match(xml, /<s:Envelope xmlns:s="http:\/\/schemas\.xmlsoap\.org\/soap\/envelope\/"/);
  assert.match(xml, /<u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">/);
  assert.match(xml, /<CurrentURI>http:\/\/192\.168\.1\.20:8787\/audio\/builtin\/builtin-class\.mp3\?x=1&amp;y=2<\/CurrentURI>/);
  assert.match(xml, /<CurrentURIMetaData>&lt;DIDL-Lite&gt;&lt;item id=&quot;0&quot;\/&gt;&lt;\/DIDL-Lite&gt;<\/CurrentURIMetaData>/);
  assert.match(xml, /<\/s:Envelope>$/);
});

test('parseSoapError 解析 UPnP 错误', () => {
  const xml = `<?xml version="1.0"?>
  <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
    <s:Body><s:Fault><detail>
      <UPnPError xmlns="urn:schemas-upnp-org:control-1-0">
        <errorCode>714</errorCode>
        <errorDescription>Illegal MIME-Type</errorDescription>
      </UPnPError>
    </detail></s:Fault></s:Body>
  </s:Envelope>`;
  const parsed = parseSoapError(xml);
  assert.equal(parsed.code, 714);
  assert.equal(parsed.description, 'Illegal MIME-Type');
  assert.equal(parseSoapError('<ok/>'), null);
});

test('buildDidlMetadata 生成合法 DIDL-Lite 并转义', () => {
  const xml = buildDidlMetadata({
    title: '校歌 <A&B>',
    url: 'http://192.168.1.20:8787/audio/upload/x.mp3?a=1&b=2',
    mime: 'audio/mpeg',
  });
  assert.match(xml, /<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0\/DIDL-Lite\/"/);
  assert.match(xml, /<dc:title>校歌 &lt;A&amp;B&gt;<\/dc:title>/);
  assert.match(xml, /<upnp:class>object\.item\.audioItem\.musicTrack<\/upnp:class>/);
  assert.match(xml, /protocolInfo="http-get:\*:audio\/mpeg:\*"/);
  assert.match(xml, /<res protocolInfo="http-get:\*:audio\/mpeg:\*">http:\/\/192\.168\.1\.20:8787\/audio\/upload\/x\.mp3\?a=1&amp;b=2<\/res>/);
});

/* ------------------------------------------------------------------ */
/* DLNA 客户端重试流程                                                  */
/* ------------------------------------------------------------------ */

test('createDlnaClient：metadata 被拒 → 空 metadata → wav 备选逐级重试', async () => {
  playCalls = 0;
  setUriCalls = 0;
  failPlayRemaining = 2; // 前两次 Play 失败（mp3 + 空 metadata），wav 成功
  const client = createDlnaClient(`${deviceBase}/description.xml`);
  const result = await client.play('http://127.0.0.1:9/audio/x.mp3', {
    title: '测试铃',
    mime: 'audio/mpeg',
    fallbackUrl: 'http://127.0.0.1:9/audio/x.wav',
    fallbackMime: 'audio/wav',
    volume: 55,
  });
  assert.equal(result.ok, true);
  assert.equal(playCalls, 3);
  assert.equal(setUriCalls, 3); // 每次 Play 前都会 SetAVTransportURI
  assert.equal(await client.getTransportInfo().then((info) => info.state), 'STOPPED');
});

test('createDlnaClient：全部失败时错误包含 HTTP 状态与 UPnPError 码', async () => {
  playCalls = 0;
  setUriCalls = 0;
  failPlayRemaining = 10;
  const client = createDlnaClient(`${deviceBase}/description.xml`);
  await assert.rejects(
    () => client.play('http://127.0.0.1:9/audio/x.mp3', { title: 'x', mime: 'audio/mpeg' }),
    (error) => {
      assert.match(error.message, /播放失败/);
      assert.equal(error.code, 701);
      assert.equal(error.status, 500);
      return true;
    },
  );
});
