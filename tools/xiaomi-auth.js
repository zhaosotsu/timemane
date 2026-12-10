#!/usr/bin/env node
/**
 * 导入小米账号，生成「小爱云端语音播报」配置
 *
 * 用法：
 *   node tools/xiaomi-auth.js                 # 自动读取 %USERPROFILE%\.config\mijia-api\auth.json
 *   node tools/xiaomi-auth.js --source=D:\path\auth.json
 *   node tools/xiaomi-auth.js --test          # 导入后向第一台在线音箱发一条测试播报
 *   node tools/xiaomi-auth.js --data-dir=.\data
 *
 * 说明：
 * - auth.json 是米家系工具（如 MiHome For Windows / mijiaAPI）扫码登录后生成的凭据文件，
 *   至少需要包含 userId 与 passToken 字段。
 * - 本脚本会写入 data/xiaomi-tts.json（含账号令牌），请勿外传或提交到代码仓库。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createCloudClient,
  fetchHomes,
  fetchHomeDevices,
  fetchMiotSpec,
  isXiaoAiSpeaker,
  loginServiceToken,
  resolveTtsActions,
  runMiotAction,
} from '../src/xiaomi/cloud.js';
import { normalizeConfig, saveConfig } from '../src/xiaomi/tts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = { source: '', dataDir: path.join(ROOT, 'data'), test: false, help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--test') options.test = true;
    else if (arg.startsWith('--source=')) options.source = arg.slice('--source='.length).trim();
    else if (arg.startsWith('--data-dir=')) options.dataDir = path.resolve(arg.slice('--data-dir='.length).trim());
  }
  return options;
}

function fail(message) {
  console.error(`\n[错误] ${message}\n`);
  process.exit(1);
}

function printHelp() {
  console.log(`
TimeMane 小爱云端语音播报 — 账号导入工具

  node tools/xiaomi-auth.js [--source=<auth.json>] [--data-dir=<目录>] [--test]

  --source     米家工具生成的 auth.json 路径
               默认: ${path.join(os.homedir(), '.config', 'mijia-api', 'auth.json')}
  --data-dir   TimeMane 数据目录，默认: ${path.join(ROOT, 'data')}
  --test       导入成功后，向第一台在线音箱发一条测试播报

生成的 data/xiaomi-tts.json 含小米账号令牌，请勿外传。
`);
}

function defaultSource() {
  const candidates = [
    path.join(os.homedir(), '.config', 'mijia-api', 'auth.json'),
    path.join(os.homedir(), '.mijia-api', 'auth.json'),
    path.join(os.homedir(), '.config', 'mijiaAPI', 'auth.json'),
  ];
  return candidates.find((item) => fs.existsSync(item)) || candidates[0];
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  const source = path.resolve(options.source || defaultSource());
  if (!fs.existsSync(source)) {
    fail(`找不到 auth.json：${source}\n\n请先安装并登录 MiHome For Windows（或其它米家客户端），再用 --source= 指定其 auth.json 路径。`);
  }
  let auth;
  try {
    auth = JSON.parse(fs.readFileSync(source, 'utf8'));
  } catch (error) {
    fail(`auth.json 无法解析：${error.message}`);
  }
  if (!auth.userId || !auth.passToken) {
    fail('auth.json 缺少 userId 或 passToken，请重新登录米家客户端后再试。');
  }
  console.log(`[1/3] 读取账号：userId=${auth.userId}（${source}）`);

  let token;
  try {
    token = await loginServiceToken({ userId: auth.userId, passToken: auth.passToken, sid: 'xiaomiio', ua: auth.ua });
  } catch (error) {
    fail(`登录小米云失败：${error.message}`);
  }
  console.log('[2/3] 已获取小米云服务令牌');

  const client = createCloudClient({
    account: { userId: auth.userId, passToken: auth.passToken, ua: auth.ua },
    token: { serviceToken: token.token, ssecurity: token.ssecurity },
  });

  const homes = await fetchHomes(client);
  const devices = [];
  for (const home of homes) {
    const list = await fetchHomeDevices(client, home);
    devices.push(...list);
  }
  const speakers = devices.filter(isXiaoAiSpeaker);
  if (!speakers.length) {
    fail('这个小米账号下没有找到小爱音箱设备。');
  }

  const supported = [];
  for (const device of speakers) {
    let actions = null;
    if (device.spec_type) {
      try {
        const spec = await fetchMiotSpec(device.spec_type);
        actions = resolveTtsActions(spec);
      } catch (error) {
        console.warn(`  ! ${device.name || device.did} 读取规格失败：${error.message}`);
      }
    }
    supported.push({
      did: String(device.did),
      name: String(device.name || device.did),
      model: String(device.model || ''),
      online: device.isOnline === true,
      specType: String(device.spec_type || ''),
      siid: actions?.siid,
      aiid: actions?.aiid,
      piid: actions?.piid,
      volume: actions?.volume || null,
      mute: actions?.mute || null,
      playable: Boolean(actions),
    });
  }

  console.log('[3/3] 小爱音箱：');
  for (const item of supported) {
    const state = item.online ? '在线' : '离线';
    const text = item.playable ? `语音播报 siid=${item.siid} aiid=${item.aiid}` : '不支持语音播报动作（跳过）';
    console.log(`  - ${item.name}（${item.model || '未知型号'}，${state}） ${text}`);
  }

  const usable = supported.filter((item) => item.playable);
  if (!usable.length) {
    fail('没有找到支持「播放文本」的小爱音箱，无法启用云端语音播报。');
  }

  const config = normalizeConfig({
    version: 1,
    importedAt: new Date().toISOString(),
    account: {
      userId: auth.userId,
      passToken: auth.passToken,
      ua: auth.ua || '',
      cUserId: auth.cUserId || '',
    },
    token: { serviceToken: token.token, ssecurity: token.ssecurity, savedAt: new Date().toISOString() },
    devices: usable.map((item) => ({
      did: item.did,
      name: item.name,
      model: item.model,
      online: item.online,
      specType: item.specType,
      siid: item.siid,
      aiid: item.aiid,
      piid: item.piid,
      volume: item.volume,
      mute: item.mute,
    })),
  });
  if (!config) fail('生成配置失败，请检查设备信息。');
  const file = saveConfig(options.dataDir, config);
  console.log(`\n✓ 已写入配置：${file}`);
  console.log('  接下来打开中控台「设置 → 小爱语音播报（云端）」启用并选择音箱。');

  if (options.test) {
    const target = config.devices.find((item) => item.online) || config.devices[0];
    console.log(`\n[测试] 向「${target.name}」发送播报…`);
    try {
      await runMiotAction(client, {
        did: target.did,
        siid: target.siid,
        aiid: target.aiid,
        inputs: [{ piid: target.piid, value: 'TimeMane 语音播报接入成功' }],
      });
      console.log('✓ 已发送，音箱应该会说「TimeMane 语音播报接入成功」。');
    } catch (error) {
      console.error(`✗ 测试播报失败：${error.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n提示：配置文件含小米账号令牌，请勿外传；删除 ${file} 即可撤回配置。`);
}

main().catch((error) => {
  console.error(`\n[错误] ${error?.stack || error?.message || error}\n`);
  process.exit(1);
});
