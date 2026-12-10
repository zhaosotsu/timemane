/**
 * DLNA/UPnP MediaRenderer 客户端（手写 SOAP）
 * 流程：SetAVTransportURI → Play；失败用空 metadata 重试一次；仍失败尝试备用（wav）URL。
 * 超时统一 5s（fetch AbortSignal.timeout），失败原因（HTTP 状态 / UPnPError）写进错误信息与 detail。
 */
import { buildDidlMetadata, buildSoapEnvelope, fetchDescription, parseSoapError } from './upnp.js';
import { httpText } from '../net.js';

export const DEFAULT_TIMEOUT_MS = 5000;
export const TRANSPORT_TIMEOUT_MS = 2000;

/** UPnP 操作错误（带 HTTP 状态 / UPnP 错误码，便于日志展示） */
export class UpnpError extends Error {
  constructor(message, { status = 0, code = null, description = '', action = '' } = {}) {
    super(message);
    this.name = 'UpnpError';
    this.status = status;
    this.code = code;
    this.description = description;
    this.action = action;
    this.detail = message;
  }
}

function errorDetail(error) {
  if (error instanceof UpnpError) {
    const parts = [error.message];
    if (error.status) parts.push(`HTTP ${error.status}`);
    if (error.code) parts.push(`UPnPError ${error.code}${error.description ? `（${error.description}）` : ''}`);
    return parts.join('：');
  }
  return String(error?.detail || error?.message || error || '未知错误');
}

function clampVolume(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.min(100, Math.max(0, Math.round(number)));
}

/**
 * 创建某个设备的 DLNA 客户端（按 speaker 缓存复用）
 * @param {string} descriptionUrl 设备 description.xml 地址
 * @param {{timeoutMs?: number}} [options]
 */
export function createDlnaClient(descriptionUrl, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let description = null;
  let descriptionLoadedAt = 0;

  async function loadDescription(force = false) {
    if (description && !force) return description;
    try {
      description = await fetchDescription(descriptionUrl, { timeoutMs: 3000 });
    } catch (error) {
      description = null;
      throw new UpnpError(`设备描述获取失败：${errorDetail(error)}`, { status: error?.status || 0 });
    }
    descriptionLoadedAt = Date.now();
    if (!description.avTransport) {
      throw new UpnpError('该设备不提供 AVTransport 服务，可能不是 DLNA 媒体渲染器');
    }
    return description;
  }

  async function soap(service, action, params = {}, requestTimeoutMs = timeoutMs) {
    const controlURL = service?.controlURL;
    if (!controlURL) {
      throw new UpnpError(`设备缺少 ${action} 对应的服务地址`, { action });
    }
    const serviceType = service.serviceType || 'urn:schemas-upnp-org:service:AVTransport:1';
    const body = buildSoapEnvelope(serviceType, action, params);
    let response;
    try {
      response = await httpText(controlURL, {
        method: 'POST',
        timeoutMs: requestTimeoutMs,
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPACTION: `"${serviceType}#${action}"`,
        },
        body,
      });
    } catch (error) {
      throw new UpnpError(`${action} 请求失败：${error?.message || error}`, { action });
    }
    if (!response.ok) {
      const soapError = parseSoapError(response.text);
      throw new UpnpError(`${action} 失败`, {
        status: response.status,
        code: soapError?.code ?? null,
        description: soapError?.description || '',
        action,
      });
    }
    return response.text;
  }

  async function setTransportUri(url, metadata) {
    const current = await loadDescription();
    await soap(current.avTransport, 'SetAVTransportURI', {
      InstanceID: 0,
      CurrentURI: url,
      CurrentURIMetaData: metadata || '',
    });
  }

  async function playAction() {
    const current = await loadDescription();
    await soap(current.avTransport, 'Play', { InstanceID: 0, Speed: '1' });
  }

  /**
   * 播放音频
   * @param {string} url 主音频地址（优先 mp3）
   * @param {{metadata?:string, mime?:string, volume?:number|null, fallbackUrl?:string|null,
   *          fallbackMime?:string, title?:string}} [options]
   */
  async function play(url, options = {}) {
    const {
      metadata = '',
      mime = 'audio/mpeg',
      volume = null,
      fallbackUrl = null,
      fallbackMime = 'audio/wav',
      title = '铃声',
    } = options;

    const primaryMetadata = metadata || buildDidlMetadata({ title, url, mime });
    const attempt = async (targetUrl, targetMeta) => {
      await setTransportUri(targetUrl, targetMeta);
      await playAction();
    };

    try {
      await attempt(url, primaryMetadata);
    } catch (firstError) {
      // 空 metadata 重试一次（部分小爱固件不接受 DIDL 元数据）
      try {
        await attempt(url, '');
      } catch (secondError) {
        if (fallbackUrl && fallbackUrl !== url) {
          try {
            await attempt(fallbackUrl, buildDidlMetadata({ title, url: fallbackUrl, mime: fallbackMime }));
          } catch (thirdError) {
            throw new UpnpError(`播放失败：${errorDetail(thirdError)}`, {
              status: thirdError?.status || 0,
              code: thirdError?.code ?? null,
              action: 'play',
            });
          }
        } else {
          throw new UpnpError(`播放失败：${errorDetail(secondError)}`, {
            status: secondError?.status || 0,
            code: secondError?.code ?? null,
            action: 'play',
          });
        }
      }
    }

    const desiredVolume = clampVolume(volume);
    if (desiredVolume !== null) {
      try {
        await setVolume(desiredVolume);
      } catch {
        // 音量设置失败不影响播放本身
      }
    }
    return { ok: true };
  }

  async function stop() {
    const current = await loadDescription();
    await soap(current.avTransport, 'Stop', { InstanceID: 0 });
    return { ok: true };
  }

  async function setVolume(value) {
    const desired = clampVolume(value);
    if (desired === null) throw new UpnpError('音量值无效');
    const current = await loadDescription();
    if (!current.renderingControl) {
      throw new UpnpError('该设备不支持音量控制（无 RenderingControl 服务）');
    }
    await soap(current.renderingControl, 'SetVolume', {
      InstanceID: 0,
      Channel: 'Master',
      DesiredVolume: desired,
    });
    return { ok: true, volume: desired };
  }

  async function getTransportInfo() {
    const current = await loadDescription();
    try {
      const text = await soap(current.avTransport, 'GetTransportInfo', { InstanceID: 0 }, TRANSPORT_TIMEOUT_MS);
      const state = /<CurrentTransportState>([^<]*)<\/CurrentTransportState>/i.exec(text);
      return { state: state ? state[1].trim() : '' };
    } catch {
      return { state: '' };
    }
  }

  return {
    descriptionUrl,
    getDescription: () => loadDescription(),
    loadedAt: () => descriptionLoadedAt,
    play,
    stop,
    setVolume,
    getTransportInfo,
    invalidate() {
      description = null;
      descriptionLoadedAt = 0;
    },
  };
}
