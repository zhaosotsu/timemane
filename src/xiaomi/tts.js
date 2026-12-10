/**
 * 小爱音箱「云端语音播报」通道
 *
 * 背景：部分小爱音箱（如小米智能音箱 OH2、小爱触屏音箱 LX04）不支持 DLNA，
 * 无法直接播放 TimeMane 的铃声音频；但可以通过小米云 MIoT 的 play-text 动作
 * 让音箱朗读任意文字。本模块把「到点喊出日程名」作为一种可选提示通道。
 *
 * - 配置文件：<dataDir>/xiaomi-tts.json（由 tools/xiaomi-auth.js 生成，含账号令牌，勿外传）
 * - 依赖公网，断网时不会响；默认关闭
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  createCloudClient,
  runMiotAction,
  setMiotProperty,
} from './cloud.js';
import { createMinaService } from './mina.js';

export const CONFIG_FILENAME = 'xiaomi-tts.json';

export function configPathOf(dataDir) {
  return path.join(dataDir || 'data', CONFIG_FILENAME);
}

function asString(value, maxLen = 200) {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
}

/** 校验并归一化配置文件；非法返回 null */
export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const account = raw.account && typeof raw.account === 'object' ? raw.account : {};
  const userId = account.userId;
  const passToken = typeof account.passToken === 'string' ? account.passToken.trim() : '';
  if (!userId || !passToken) return null;
  const devices = [];
  for (const item of Array.isArray(raw.devices) ? raw.devices : []) {
    if (!item || typeof item !== 'object') continue;
    const did = asString(item.did, 80);
    const siid = Number(item.siid);
    const aiid = Number(item.aiid);
    const piid = Number(item.piid) || 1;
    if (!did || !Number.isFinite(siid) || !Number.isFinite(aiid)) continue;
    const volume = item.volume && Number.isFinite(Number(item.volume.siid)) && Number.isFinite(Number(item.volume.piid))
      ? { siid: Number(item.volume.siid), piid: Number(item.volume.piid) }
      : null;
    // 静音属性：新配置里带 mute；旧配置文件只有 volume 时，按 MIoT 音箱服务的固定结构回退到 (volume.siid, 2)
    const mute = item.mute && Number.isFinite(Number(item.mute.siid)) && Number.isFinite(Number(item.mute.piid))
      ? { siid: Number(item.mute.siid), piid: Number(item.mute.piid) }
      : (volume ? { siid: volume.siid, piid: 2 } : null);
    devices.push({
      did,
      name: asString(item.name, 60) || did,
      model: asString(item.model, 80),
      online: item.online === true,
      specType: asString(item.specType, 160),
      siid,
      aiid,
      piid,
      volume,
      mute,
    });
  }
  const token = raw.token && typeof raw.token === 'object' ? raw.token : {};
  // MiNA（micoapi）云 TTS 令牌与设备映射；旧配置文件没有这个字段时返回 null，首次播报会自动登录补齐
  let mina = null;
  if (raw.mina && typeof raw.mina === 'object' && typeof raw.mina.serviceToken === 'string' && raw.mina.serviceToken) {
    mina = {
      deviceId: asString(raw.mina.deviceId, 32),
      userId: asString(raw.mina.userId, 80),
      serviceToken: asString(raw.mina.serviceToken, 400),
      savedAt: asString(raw.mina.savedAt, 40),
      devices: (Array.isArray(raw.mina.devices) ? raw.mina.devices : [])
        .map((item) => ({
          deviceID: asString(item?.deviceID, 80),
          miotDID: asString(item?.miotDID, 80),
          hardware: asString(item?.hardware, 40),
          name: asString(item?.name, 60),
          online: item?.online === true,
        }))
        .filter((item) => item.deviceID && item.miotDID),
    };
  }
  return {
    version: 1,
    importedAt: asString(raw.importedAt, 40),
    account: {
      userId,
      passToken,
      ua: asString(account.ua, 200),
      cUserId: asString(account.cUserId, 80),
    },
    token: {
      serviceToken: asString(token.serviceToken, 400),
      ssecurity: asString(token.ssecurity, 200),
      savedAt: asString(token.savedAt, 40),
    },
    mina,
    devices,
  };
}

export function loadConfig(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPathOf(dataDir), 'utf8'));
    return normalizeConfig(raw);
  } catch {
    return null;
  }
}

export function saveConfig(dataDir, config) {
  const file = configPathOf(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  return file;
}

/** 组装播报文本：前缀 + 日程名 + 后缀 */
export function buildAnnounceText(ttsSettings, name) {
  const prefix = asString(ttsSettings?.prefix, 20);
  const suffix = asString(ttsSettings?.suffix, 20);
  const base = asString(name, 80) || '提示';
  return `${prefix}${base}${suffix}`.slice(0, 120).trim();
}

/**
 * 创建播报器
 * @param {{dataDir:string, logger?:Console}} options
 */
export function createXiaomiTts({ dataDir, logger = console } = {}) {
  let config = loadConfig(dataDir);
  let mina = null;
  let lastAt = '';
  let lastError = '';
  let lastResults = [];
  // 记录「音量属性不可写」的设备，避免每次播报都白试一次（OH2/LX04 等型号）
  const volumeUnwritable = new Set();

  /** MiNA 云 TTS 服务（懒加载；登录令牌会写回 data/xiaomi-tts.json） */
  function getMina() {
    if (mina) return mina;
    if (!config) return null;
    try {
      mina = createMinaService({
        config,
        logger,
        saveConfig: (next) => saveConfig(dataDir, next),
      });
    } catch (error) {
      logger.warn?.('[TimeMane] 初始化 MiNA 云 TTS 失败：', error?.message || error);
      mina = null;
    }
    return mina;
  }

  function status() {
    return {
      configured: Boolean(config && config.devices.length),
      channel: config?.mina?.serviceToken ? 'mina' : 'miot',
      attached: Boolean(config),
      devices: config
        ? config.devices.map((device) => ({
          did: device.did,
          name: device.name,
          model: device.model,
          online: device.online,
        }))
        : [],
      importedAt: config?.importedAt || '',
      lastAt,
      lastError,
      lastResults,
    };
  }

  /** 重新读取磁盘配置（导入/更新令牌后调用） */
  function reload() {
    config = loadConfig(dataDir);
    mina = null;
    if (!config) {
      lastError = '未找到有效的 data/xiaomi-tts.json';
    }
    return status();
  }

  /**
   * 向指定音箱发送语音播报
   * @param {string} text
   * @param {{dids?:string[], volume?:number|null}} [options]
   * @returns {Promise<{ok:boolean, text:string, results:object[], detail:string}>}
   */
  async function announce(text, { dids = [], volume = null, channel = null } = {}) {
    if (!config || !config.devices.length) {
      throw new Error('未配置小米云账号，请先在服务器上运行 node tools/xiaomi-auth.js');
    }
    const content = asString(text, 120);
    if (!content) throw new Error('播报内容不能为空');
    const wanted = new Set((Array.isArray(dids) ? dids : []).filter((id) => typeof id === 'string' && id));
    const targets = wanted.size ? config.devices.filter((device) => wanted.has(device.did)) : [...config.devices];
    if (!targets.length) {
      throw new Error('没有匹配到已配置的小爱音箱');
    }

    const client = createCloudClient({
      account: { ...config.account },
      token: config.token?.serviceToken && config.token?.ssecurity ? { ...config.token } : null,
      onToken: (token) => {
        config.token = { ...token };
        try {
          saveConfig(dataDir, config);
        } catch (error) {
          logger.warn?.('[TimeMane] 保存小米云令牌失败：', error?.message || error);
        }
      },
    });

    const results = [];
    const minaService = channel === 'miot' ? null : getMina();
    let minaDevices = [];
    if (minaService) {
      try {
        minaDevices = await minaService.devices();
      } catch (error) {
        logger.warn?.('[TimeMane] 连接 MiNA 云 TTS 失败，稍后改用 MIoT 动作：', error?.message || error);
        minaDevices = [];
      }
    }

    // 旧通道（MIoT play-text + 音量/静音属性）：只给不在 MiNA 设备列表里的音箱兜底用
    async function announceViaMiot(device) {
      const notes = [];
      if (volume !== null && volume !== undefined && device.volume && !volumeUnwritable.has(device.did)) {
        const volumeValue = Math.max(1, Math.min(100, Math.round(Number(volume) || 60)));
        try {
          await setMiotProperty(client, {
            did: device.did,
            siid: device.volume.siid,
            piid: device.volume.piid,
            value: volumeValue,
          });
        } catch (error) {
          // 个别型号的音量属性确实不可写；设音量失败不应阻断播报
          volumeUnwritable.add(device.did);
          notes.push('设音量失败（已改用音箱当前音量）');
          logger.warn?.(`[TimeMane] 设置「${device.name}」音量失败（已忽略，继续播报）：`, error?.message || error);
        }
      }
      if (device.mute) {
        try {
          await setMiotProperty(client, {
            did: device.did,
            siid: device.mute.siid,
            piid: device.mute.piid,
            value: false,
          });
        } catch (error) {
          notes.push('取消静音失败');
          logger.warn?.(`[TimeMane] 取消「${device.name}」静音失败（已忽略，继续播报）：`, error?.message || error);
        }
      }
      await runMiotAction(client, {
        did: device.did,
        siid: device.siid,
        aiid: device.aiid,
        inputs: [{ piid: device.piid, value: content }],
      });
      return notes;
    }

    for (const device of targets) {
      const startedAt = Date.now();
      const minaDevice = minaService
        ? minaDevices.find((item) => String(item.miotDID) === String(device.did))
        : null;
      // 离线设备直接跳过：既避免无意义的云端请求，也避免把失败混进「已播报」
      const offline = minaDevice ? !minaDevice.online : device.online === false;
      if (offline) {
        results.push({
          did: device.did,
          name: device.name,
          ok: false,
          detail: '设备离线，跳过播报',
          channel: minaDevice ? 'mina' : 'miot',
          tookMs: Date.now() - startedAt,
        });
        continue;
      }
      try {
        if (minaService && minaDevice) {
          // 先停掉正在播放的音乐：避免「播报被音乐盖住」或「说完又继续放歌」
          try {
            await minaService.stop(minaDevice.deviceID);
          } catch (error) {
            logger.warn?.(`[TimeMane] 停止「${device.name}」当前播放失败（已忽略）：`, error?.message || error);
          }
          if (volume !== null && volume !== undefined) {
            try {
              await minaService.setVolume(minaDevice.deviceID, volume);
            } catch (error) {
              logger.warn?.(`[TimeMane] 设置「${device.name}」音量失败（已忽略）：`, error?.message || error);
            }
          }
          await minaService.textToSpeech(minaDevice.deviceID, content);
          results.push({
            did: device.did,
            name: device.name,
            ok: true,
            detail: '已发送播报（MiNA 云 TTS）',
            channel: 'mina',
            tookMs: Date.now() - startedAt,
          });
          continue;
        }
        const notes = await announceViaMiot(device);
        results.push({
          did: device.did,
          name: device.name,
          ok: true,
          detail: notes.length ? `已发送播报（MIoT 动作；${notes.join('；')}）` : '已发送播报（MIoT 动作）',
          channel: 'miot',
          tookMs: Date.now() - startedAt,
        });
      } catch (error) {
        results.push({
          did: device.did,
          name: device.name,
          ok: false,
          detail: String(error?.message || error).slice(0, 200),
          channel: minaDevice ? 'mina' : 'miot',
          tookMs: Date.now() - startedAt,
        });
      }
    }
    const okCount = results.filter((item) => item.ok).length;
    const failed = results.filter((item) => !item.ok);
    lastAt = new Date().toISOString();
    lastResults = results;
    lastError = failed.length ? failed.map((item) => `${item.name}：${item.detail}`).join('；').slice(0, 200) : '';
    if (okCount === 0) {
      logger.warn?.(`[TimeMane] 语音播报全部失败：${lastError}`);
    }
    return {
      ok: okCount > 0,
      text: content,
      results,
      detail: okCount === results.length
        ? `已播报：${content}`
        : `${okCount} 成功 / ${failed.length} 失败（${lastError}）`,
    };
  }

  return {
    status,
    announce,
    reload,
  };
}
