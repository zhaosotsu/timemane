/**
 * UPnP 设备描述解析 + SOAP/DIDL 构造（手写字符串解析，零依赖）
 * 只覆盖 MediaRenderer 需要的字段：friendlyName / modelName / UDN / AVTransport / RenderingControl
 */
import { httpText } from '../net.js';

const XML_ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** 反转义 XML 文本 */
export function decodeXmlText(value) {
  return String(value ?? '')
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
      if (entity[0] === '#') {
        const isHex = entity[1] === 'x' || entity[1] === 'X';
        const code = Number.parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
        if (Number.isFinite(code) && code >= 0) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        return match;
      }
      const mapped = XML_ENTITY_MAP[entity.toLowerCase()];
      return mapped === undefined ? match : mapped;
    })
    .replace(/\r\n?/g, '\n');
}

/** 转义 XML 文本/属性值 */
export function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

/** 取第一个匹配标签的文本内容（已反转义、去首尾空白） */
export function xmlText(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  const match = re.exec(String(xml || ''));
  if (!match) return null;
  return decodeXmlText(match[1]).trim();
}

/** 相对 URL 按基准地址解析 */
function resolveUrl(base, relative) {
  const rel = String(relative || '').trim();
  if (!rel) return null;
  try {
    return new URL(rel, base || undefined).href;
  } catch {
    return null;
  }
}

/**
 * 解析 UPnP device description XML
 * @param {string} xml
 * @param {string} [location] description 的绝对地址（用于解析相对 controlURL）
 * @returns {{
 *   deviceType: string, friendlyName: string, modelName: string, udn: string,
 *   services: object[],
 *   avTransport: {serviceType:string, controlURL:string, scpdURL:string|null}|null,
 *   renderingControl: {serviceType:string, controlURL:string, scpdURL:string|null}|null,
 * }}
 */
export function parseDeviceDescription(xml, location = '') {
  const source = String(xml || '');
  const services = [];
  const serviceRe = /<service(?:\s[^>]*)?>([\s\S]*?)<\/service>/gi;
  let match;
  while ((match = serviceRe.exec(source))) {
    const block = match[1];
    const serviceType = xmlText(block, 'serviceType') || '';
    const controlURL = xmlText(block, 'controlURL') || '';
    const scpdURL = xmlText(block, 'scpdURL') || '';
    const eventSubURL = xmlText(block, 'eventSubURL') || '';
    if (!serviceType && !controlURL) continue;
    services.push({ serviceType, controlURL, scpdURL, eventSubURL });
  }

  function findService(kind) {
    const found =
      services.find((s) => s.serviceType.includes(`:${kind}:`)) ||
      services.find((s) => s.serviceType.toLowerCase().includes(kind.toLowerCase()));
    if (!found) return null;
    const control = resolveUrl(location, found.controlURL);
    if (!control) return null;
    return {
      serviceType: found.serviceType,
      controlURL: control,
      scpdURL: resolveUrl(location, found.scpdURL),
    };
  }

  return {
    deviceType: xmlText(source, 'deviceType') || '',
    friendlyName: xmlText(source, 'friendlyName') || '',
    modelName: xmlText(source, 'modelName') || '',
    udn: xmlText(source, 'UDN') || '',
    services,
    avTransport: findService('AVTransport'),
    renderingControl: findService('RenderingControl'),
  };
}

/**
 * 获取并解析设备描述
 * @param {string} location
 * @param {{timeoutMs?: number}} [options]
 */
export async function fetchDescription(location, { timeoutMs = 3000 } = {}) {
  const url = String(location || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    throw Object.assign(new Error(`无效的设备描述地址：${url || '（空）'}`), { detail: '描述地址无效' });
  }
  let response;
  try {
    response = await httpText(url, {
      timeoutMs,
      headers: { Accept: 'text/xml, application/xml;q=0.9, */*;q=0.8' },
    });
  } catch (error) {
    throw Object.assign(new Error(`获取设备描述失败：${error?.message || error}`), {
      detail: '无法连接设备描述地址（超时或被拒绝）',
      cause: error,
    });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`获取设备描述失败：HTTP ${response.status}`), {
      status: response.status,
      detail: `设备返回 HTTP ${response.status}`,
    });
  }
  if (!/<(?:root|device)[\s>]/i.test(response.text)) {
    throw Object.assign(new Error('设备描述不是有效的 UPnP XML'), { detail: '设备描述格式无法识别' });
  }
  const parsed = parseDeviceDescription(response.text, url);
  return { ...parsed, location: url, descriptionUrl: url };
}

/**
 * 构造 UPnP SOAP 请求 envelope
 * @param {string} serviceType 例 urn:schemas-upnp-org:service:AVTransport:1
 * @param {string} action 例 SetAVTransportURI
 * @param {Record<string, string|number>} [params]
 */
export function buildSoapEnvelope(serviceType, action, params = {}) {
  const args = Object.keys(params || {})
    .map((key) => `      <${key}>${escapeXml(params[key])}</${key}>`)
    .join('\n');
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    '  <s:Body>',
    `    <u:${action} xmlns:u="${escapeXml(serviceType)}">`,
    args,
    `    </u:${action}>`,
    '  </s:Body>',
    '</s:Envelope>',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * 解析 SOAP Fault（UPnPError）
 * @returns {{code: number|null, description: string}|null}
 */
export function parseSoapError(xml) {
  const source = String(xml || '');
  const codeText = xmlText(source, 'errorCode');
  const description = xmlText(source, 'errorDescription');
  if (codeText === null && description === null) return null;
  const code = codeText === null ? null : Number(codeText);
  return {
    code: Number.isFinite(code) ? code : null,
    description: description || '',
  };
}

/**
 * 构造 DIDL-Lite 元数据（DLNA 推送音频时用；小爱部分固件需要空 metadata，由调用方重试）
 * @param {{title?: string, url: string, mime?: string}} options
 */
export function buildDidlMetadata({ title = '铃声', url = '', mime = 'audio/mpeg' } = {}) {
  const safeMime = String(mime || 'audio/mpeg').replace(/["<>]/g, '');
  return [
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">',
    '<item id="0" parentID="-1" restricted="1">',
    `<dc:title>${escapeXml(title)}</dc:title>`,
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>',
    `<res protocolInfo="http-get:*:${safeMime}:*">${escapeXml(url)}</res>`,
    '</item>',
    '</DIDL-Lite>',
  ].join('');
}
