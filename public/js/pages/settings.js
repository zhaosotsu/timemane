/**
 * 设置页
 * 学校信息 / 播放与模式 / PIN 安全 / 备份导入导出 / 服务器信息 / 关于
 */

import {
  h,
  dateKey,
  fmtClock,
  fmtDateCN,
  fmtDuration,
  fmtRelative,
  copyText,
} from '../util.js';
import { icon, platformIconName } from '../icons.js';
import { api, token, downloadBackup } from '../api.js';
import { getState, getRuntime, applySnapshot, store, serverNow, setHealth } from '../store.js';
import {
  badge,
  card,
  confirmDialog,
  formRow,
  openModal,
  pageHead,
  runAction,
  selectControl,
  setBusy,
  switchField,
  toast,
  toastError,
  toastResults,
} from '../ui.js';
import { auditionBell } from '../audio.js';
import {
  getClientId,
  detectPlatform,
  platformLabel,
  detectClientName,
} from '../presence.js';
import { runtimeClients as runtimeClientsSafe } from '../model.js';
import { applyTheme, getMode, modeLabel } from '../theme.js';

export const id = 'settings';
export const title = '设置';

let healthRequested = false;
/** 小爱语音播报状态（异步加载，成功后缓存） */
let xiaomiStatusCache = null;
let xiaomiStatusRequested = false;
/** AI 调整课表服务状态（异步加载，成功后缓存） */
let aiStatusCache = null;
let aiStatusRequested = false;
let aiStatusFailed = false;
/** 最近一次 AI 连接测试结果：{ ok, message } */
let aiTestResult = null;

export function render(view, ctx) {
  const state = getState();
  const runtime = getRuntime();
  view.innerHTML = '';
  if (!state) return;

  const settings = state.settings || {};
  const health = store.health;

  if (!health && !healthRequested) {
    healthRequested = true;
    api.health().then((data) => {
      if (data) setHealth(data);
      ctx.rerender();
    }).catch(() => {
      healthRequested = false;
    });
  }

  if (!xiaomiStatusCache && !xiaomiStatusRequested) {
    xiaomiStatusRequested = true;
    api.xiaomiStatus()
      .then((data) => {
        xiaomiStatusCache = data || null;
        ctx.rerender();
      })
      .catch(() => {
        /* 未配置或服务不可用时保持未配置状态 */
        xiaomiStatusCache = { configured: false, devices: [], settings: settings.xiaomiTts || {} };
        ctx.rerender();
      })
      .finally(() => {
        xiaomiStatusRequested = false;
      });
  }

  view.append(
    pageHead({
      title: '设置',
      desc: '修改后立即生效并同步到所有在线中控台',
    }),
    h('div', { class: 'settings-columns' },
      h('div', { class: 'settings-col' },
        schoolCard(settings, ctx),
        playbackCard(settings, ctx),
        formalBellCard(settings, ctx),
        appearanceCard(ctx),
        xiaomiTtsCard(settings, ctx),
        pinCard(settings, ctx),
      ),
      h('div', { class: 'settings-col' },
        aiSettingsCard(settings, ctx),
        backupCard(ctx),
        serverCard(state, runtime, health, ctx),
        aboutCard(health),
      ),
    ),
  );
}

/* ---------------------------------------------------------------- 学校信息 */

function schoolCard(settings, ctx) {
  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '30',
    value: settings.schoolName || '',
    placeholder: '例如：晨光实验学校',
  });
  const consoleInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '20',
    value: settings.consoleName || '',
    placeholder: '例如：总控台',
  });
  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '保存');
  saveBtn.addEventListener('click', async () => {
    const schoolName = nameInput.value.trim();
    if (!schoolName) {
      toast('学校名称不能为空', { type: 'warn' });
      nameInput.focus();
      return;
    }
    const res = await runAction(saveBtn, () => api.patchSettings({
      schoolName,
      consoleName: consoleInput.value.trim() || '总控台',
    }));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toast('学校信息已保存', { type: 'success' });
  });

  return card({
    title: '学校信息',
    desc: '显示在总览顶部与手机端标题',
    iconName: 'school',
    children: [
      h('div', { class: 'form-grid' },
        formRow({ label: '学校名称', control: nameInput, required: true }),
        formRow({ label: '中控台名称', control: consoleInput, hint: '例如「总控台」「广播室」' }),
      ),
      h('div', { class: 'card-actions right' }, saveBtn),
    ],
  });
}

/* -------------------------------------------------------------- 播放与模式 */

/** 「测试本机出声」：走 /api/play；没有音箱时由本机声卡兜底播放 */
function testPcAudioButton() {
  const btn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('speaker', 15), '测试本机出声');
  btn.addEventListener('click', async () => {
    const state = getState();
    const bells = state?.bells || [];
    const bell = bells.find((item) => item.id === 'builtin-test') || bells.find((item) => item.kind === 'builtin');
    if (!bell) {
      toast('铃声库里没有可用的测试音', { type: 'warn' });
      return;
    }
    const res = await runAction(btn, () => api.play({ bellId: bell.id, targets: ['all'], name: '本机声卡测试' }));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toastResults(res.results, { successText: '测试音已发送到本机声卡' });
  });
  return btn;
}

function playbackCard(settings, ctx) {
  async function patch(key, value, successText, tone = 'success') {
    try {
      const res = await api.patchSettings({ [key]: value });
      if (res && res.state) applySnapshot(res, 'mutation');
      if (successText) toast(successText, { type: tone });
    } catch (error) {
      toastError(error);
      // 重新渲染以恢复真实状态
      ctx.rerender();
    }
  }

  const volumeValue = Number.isFinite(settings.defaultVolume) ? settings.defaultVolume : 60;
  const volumeLabel = h('span', { class: 'range-value', text: `${volumeValue}%` });
  const volumeInput = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(volumeValue),
    'aria-label': '默认音量',
    onInput: (event) => { volumeLabel.textContent = `${event.target.value}%`; },
    onChange: (event) => patch('defaultVolume', Number(event.target.value), `默认音量已设为 ${event.target.value}%`),
  });

  return card({
    title: '播放与模式',
    desc: '控制打铃的发声方式与默认音量',
    iconName: 'volume',
    children: [
      h('div', { class: 'volume-control settings-volume' }, icon('volume', 17), volumeInput, volumeLabel),
      h('div', { class: 'switch-list' },
        switchField({
          label: '模拟模式',
          desc: '只写日志不发声，用于演示与排错',
          checked: Boolean(settings.dryRun),
          onChange: (event) => patch('dryRun', event.target.checked, event.target.checked ? '已开启模拟模式' : '已关闭模拟模式', event.target.checked ? 'warn' : 'success'),
        }),
        switchField({
          label: '全局静音',
          desc: '到点不播放，但仍会记录日志',
          checked: Boolean(settings.muteAll),
          onChange: (event) => patch('muteAll', event.target.checked, event.target.checked ? '已开启全局静音' : '已关闭全局静音', event.target.checked ? 'warn' : 'success'),
        }),
        h('div', { class: 'switch-extra' },
          switchField({
            label: '本机声卡兜底',
            desc: '没有可用音箱时，用服务器电脑的音频输出打铃',
            checked: Boolean(settings.localFallback),
            onChange: (event) => patch('localFallback', event.target.checked, '设置已保存'),
          }),
          h('div', { class: 'switch-extra-actions' },
            testPcAudioButton(),
            h('span', { class: 'muted small switch-extra-hint', text: '走服务器声卡（不是浏览器试听）' }),
          ),
          h('p', { class: 'muted small switch-extra-hint', text: '只用电脑打铃时：先把系统音量调到合适位置；双击 tools\\autostart.bat 设开机自启，再运行 tools\\doctor.bat 体检（睡眠 / 自启 / 声卡 / 日志）。' }),
        ),
        switchField({
          label: '启动时自动发现音箱',
          desc: '服务器启动后自动进行一次 SSDP 扫描',
          checked: settings.autoDiscover !== false,
          onChange: (event) => patch('autoDiscover', event.target.checked, '设置已保存'),
        }),
        switchField({
          label: '优先推送 mp3',
          desc: '兼容性最好；关闭后部分设备可能尝试 wav',
          checked: settings.preferMp3 !== false,
          onChange: (event) => patch('preferMp3', event.target.checked, '设置已保存'),
        }),
      ),
    ],
  });
}

/* ---------------------------------------------------------------- 外观主题 */

function appearanceCard(ctx) {
  const current = getMode();
  const options = [
    { mode: 'light', label: '浅色', iconName: 'sun', hint: '明亮清爽，白天/投影更清晰' },
    { mode: 'dark', label: '深色', iconName: 'moon', hint: '暗光环境更舒适' },
    { mode: 'auto', label: '跟随系统', iconName: 'desktop', hint: '按设备外观设置自动切换' },
  ];
  const chips = options.map((option) => {
    const active = current === option.mode;
    const btn = h('button', {
      class: `theme-chip${active ? ' is-active' : ''}`,
      type: 'button',
      title: option.hint,
      'aria-pressed': active ? 'true' : 'false',
      onClick: () => {
        applyTheme(option.mode);
        toast(`外观已切换为${modeLabel(option.mode)}`, { type: 'success', timeout: 1600 });
        ctx.rerender?.();
      },
    }, icon(option.iconName, 15), h('span', { text: option.label }));
    return btn;
  });

  return card({
    title: '外观',
    desc: '浅色 / 深色 / 跟随系统 · 仅对本设备生效',
    iconName: 'sun',
    children: [
      h('div', { class: 'form-section' },
        h('div', { class: 'theme-picker' }, chips),
        h('p', { class: 'muted small', text: '切换立即生效，带平滑动效；手机和电脑可以各自选择喜欢的样式。' }),
      ),
    ],
  });
}

/* --------------------------------------------- 小爱云端语音播报 */

function xiaomiTtsCard(settings, ctx) {
  const status = xiaomiStatusCache;
  const tts = settings.xiaomiTts || {};
  const configured = Boolean(status && status.configured);
  const devices = status?.devices || [];

  if (!configured) {
    return card({
      title: '小爱语音播报（云端）',
      desc: '给不支持 DLNA 的小爱音箱用：到点让音箱朗读日程名称（需要服务器能上外网）',
      iconName: 'speaker',
      children: [
        h('p', { class: 'muted small', text: '未检测到小米账号配置。请在服务器项目目录运行一次：' }),
        h('p', { class: 'muted small' }, h('code', { text: 'node tools/xiaomi-auth.js --test' })),
        h('p', {
          class: 'muted small',
          text: '它会读取 MiHome For Windows 的登录凭据，生成 data/xiaomi-tts.json，并让第一台在线音箱试说一句。完成后点「重新读取」。',
        }),
        h('div', { class: 'card-actions' },
          h('button', {
            class: 'btn btn-ghost btn-sm',
            type: 'button',
            onClick: () => {
              xiaomiStatusCache = null;
              xiaomiStatusRequested = false;
              ctx.rerender();
            },
          }, icon('refresh', 15), '重新读取'),
        ),
        h('p', { class: 'muted small', text: '注意：这是语音播报，不是铃声；服务器断网时不会响。' }),
      ],
    });
  }

  const selected = new Set(Array.isArray(tts.dids) ? tts.dids : []);
  let useAll = selected.size === 0;
  const allCheckbox = h('input', { type: 'checkbox', class: 'checkbox', checked: useAll ? '' : null });
  const deviceList = h('div', { class: 'form-section' },
    h('div', { class: 'form-section-title', text: '播报到哪些音箱' }),
    h('div', { class: 'skip-list' },
      h('label', { class: 'skip-item' }, allCheckbox, h('span', { class: 'skip-name', text: '全部已配置音箱（默认）' })),
      devices.map((device) => {
        const checkbox = h('input', {
          type: 'checkbox',
          class: 'checkbox',
          value: device.did,
          checked: selected.has(device.did) ? '' : null,
          disabled: useAll ? '' : null,
        });
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) selected.add(device.did);
          else selected.delete(device.did);
        });
        return h('label', { class: 'skip-item' },
          checkbox,
          h('span', { class: 'skip-name', text: device.name || device.did }),
          badge(device.online ? '在线' : '离线', device.online ? 'ok' : 'warn'),
        );
      }),
    ),
    devices.length ? null : h('p', { class: 'muted small', text: '配置文件里没有可用音箱，请重新运行 node tools/xiaomi-auth.js' }),
  );

  // 逐台试播：排查「为什么只有一台小爱不响」时最快——每台单独发一句，看谁不吭声
  const deviceTestList = devices.length ? h('div', { class: 'form-section' },
    h('div', { class: 'form-section-title', text: '逐台试播（排查哪一台没声音）' }),
    h('div', { class: 'skip-list' },
      devices.map((device) => {
        const testOneBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '试播');
        testOneBtn.addEventListener('click', async () => {
          try {
            setBusy(testOneBtn, true);
            const res = await api.xiaomiTest(`测试：${device.name || '小爱音箱'}`, [device.did]);
            const one = (res?.results || [])[0];
            if (one?.ok) toast(`已发送到「${device.name || '小爱音箱'}」`, { type: 'success' });
            else toast(`「${device.name || '小爱音箱'}」播报失败`, { type: 'error', detail: one?.detail || res?.detail || '请检查日志' });
          } catch (error) {
            toastError(error);
          } finally {
            setBusy(testOneBtn, false);
          }
        });
        return h('div', { class: 'skip-item' },
          h('span', { class: 'skip-name', text: device.name || device.did }),
          badge(device.online ? '在线' : '离线', device.online ? 'ok' : 'warn'),
          testOneBtn,
        );
      }),
    ),
  ) : null;

  const syncDisabled = () => {
    deviceList.querySelectorAll('input.checkbox[value]').forEach((input) => {
      input.disabled = useAll;
      if (useAll) input.checked = false;
    });
    if (!useAll) selected.clear();
  };
  allCheckbox.addEventListener('change', () => {
    useAll = allCheckbox.checked;
    syncDisabled();
  });

  const prefixInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '20',
    value: tts.prefix || '',
    placeholder: '例如：叮咚，',
  });
  const suffixInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '20',
    value: tts.suffix || '',
    placeholder: '例如：时间到了',
  });

  const enableSwitch = switchField({
    label: '启用语音播报',
    desc: '打铃时让音箱朗读「日程名称」；默认关闭',
    checked: tts.enabled === true,
    onChange: async (event) => {
      const checked = event.target.checked;
      try {
        const res = await api.patchSettings({ xiaomiTts: { ...tts, enabled: checked } });
        if (res?.state) applySnapshot(res, 'mutation');
        if (xiaomiStatusCache) xiaomiStatusCache = { ...xiaomiStatusCache, settings: res?.state?.settings?.xiaomiTts };
        toast(checked ? '已启用语音播报' : '已关闭语音播报', { type: checked ? 'success' : 'info' });
      } catch (error) {
        event.target.checked = !checked;
        toastError(error);
      }
    },
  });

  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '保存播报设置');
  saveBtn.addEventListener('click', async () => {
    try {
      const res = await api.patchSettings({
        xiaomiTts: {
          enabled: enableSwitch.querySelector('input').checked,
          dids: useAll ? [] : [...selected],
          prefix: prefixInput.value.trim(),
          suffix: suffixInput.value.trim(),
        },
      });
      if (res?.state) applySnapshot(res, 'mutation');
      if (xiaomiStatusCache) xiaomiStatusCache = { ...xiaomiStatusCache, settings: res?.state?.settings?.xiaomiTts };
      toast('语音播报设置已保存', { type: 'success' });
    } catch (error) {
      toastError(error);
    }
  });

  const testBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('volume', 15), '测试播报');
  testBtn.addEventListener('click', async () => {
    try {
      setBusy(testBtn, true);
      const res = await api.xiaomiTest('语音播报测试，收到请回答');
      const names = (res?.results || []).map((r) => `${r.name}${r.ok ? '✓' : '✗'}`).join('、');
      if (res?.ok) toast(`已发送${names ? `（${names}）` : ''}，音箱应该会说话`, { type: 'success' });
      else toast('播报失败', { type: 'error', detail: names || res?.detail || '请检查日志' });
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(testBtn, false);
    }
  });

  const lastInfo = status.lastAt
    ? `上次播报：${fmtRelative(status.lastAt, serverNow())}${status.lastError ? ` · ${status.lastError}` : ''}`
    : '尚未播报过';

  return card({
    title: '小爱语音播报（云端）',
    desc: '给不支持 DLNA 的小爱音箱用：到点让音箱朗读日程名称（需要外网）',
    iconName: 'speaker',
    children: [
      h('div', { class: 'form-section-head' },
        badge(`已导入 ${devices.length} 台音箱`, 'ok'),
        h('span', { class: 'muted small', text: lastInfo }),
      ),
      enableSwitch,
      deviceList,
      deviceTestList,
      h('div', { class: 'form-grid' },
        formRow({ label: '播报前缀', control: prefixInput, hint: '可留空；例如「叮咚，」' }),
        formRow({ label: '播报后缀', control: suffixInput, hint: '可留空；例如「时间到了」' }),
      ),
      h('div', { class: 'card-actions right' }, saveBtn, testBtn),
      h('p', {
        class: 'muted small',
        text: '说明：语音播报不是铃声；依赖公网与小米账号，断网时不会响。播报前会自动把音量调到「全局默认音量」并取消音箱静音，所以被静音/音量太低的音箱也能出声。账号令牌保存在 data/xiaomi-tts.json，请勿外传。',
      }),
    ],
  });
}

/* --------------------------------------------------------------------- PIN */

function pinCard(settings, ctx) {
  const pinEnabled = Boolean(settings.pinEnabled ?? store.auth.pinEnabled);
  const currentInput = pinEnabled ? h('input', {
    class: 'input',
    type: 'password',
    inputmode: 'numeric',
    maxlength: '8',
    placeholder: '当前 PIN',
    autocomplete: 'current-password',
  }) : null;
  const newInput = h('input', {
    class: 'input',
    type: 'password',
    inputmode: 'numeric',
    maxlength: '8',
    placeholder: '4–8 位数字',
    autocomplete: 'new-password',
  });
  const confirmInput = h('input', {
    class: 'input',
    type: 'password',
    inputmode: 'numeric',
    maxlength: '8',
    placeholder: '再次输入新 PIN',
    autocomplete: 'new-password',
  });
  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('lock', 15), pinEnabled ? '修改 PIN' : '设置 PIN');
  const cancelPinBtn = pinEnabled
    ? h('button', { class: 'btn btn-danger btn-sm', type: 'button' }, icon('logout', 15), '取消 PIN')
    : null;

  saveBtn.addEventListener('click', async () => {
    const pin = newInput.value.trim();
    const confirm = confirmInput.value.trim();
    if (!/^\d{4,8}$/.test(pin)) {
      toast('PIN 必须是 4–8 位数字', { type: 'warn' });
      newInput.focus();
      return;
    }
    if (pin !== confirm) {
      toast('两次输入的 PIN 不一致', { type: 'warn' });
      confirmInput.focus();
      return;
    }
    if (pinEnabled && !/^\d{4,8}$/.test(currentInput.value.trim())) {
      toast('请输入当前 PIN', { type: 'warn' });
      currentInput.focus();
      return;
    }
    setBusy(saveBtn, true);
    try {
      const res = await api.setPin(pin, pinEnabled ? currentInput.value.trim() : undefined);
      if (res && res.state) applySnapshot(res, 'mutation');
      // PIN 变更后旧 token 失效，立即用新 PIN 重新登录
      const loginRes = await api.login(pin);
      if (loginRes && loginRes.token) {
        token.set(loginRes.token);
        store.auth = { pinEnabled: true, hasToken: true };
      }
      if (ctx.reconnectEvents) ctx.reconnectEvents();
      toast(pinEnabled ? 'PIN 已更新' : 'PIN 已设置，下次打开需要输入', { type: 'success' });
      ctx.rerender();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  });

  if (cancelPinBtn) {
    cancelPinBtn.addEventListener('click', async () => {
      const currentPin = currentInput.value.trim();
      if (!/^\d{4,8}$/.test(currentPin)) {
        toast('请先输入当前 PIN 再取消', { type: 'warn' });
        currentInput.focus();
        return;
      }
      setBusy(cancelPinBtn, true);
      try {
        const res = await api.setPin('', currentPin);
        if (res && res.state) applySnapshot(res, 'mutation');
        token.clear();
        store.auth = { pinEnabled: false, hasToken: false };
        if (ctx.reconnectEvents) ctx.reconnectEvents();
        toast('PIN 已取消，局域网内打开即可直接使用', { type: 'warn' });
        ctx.rerender();
      } catch (error) {
        toastError(error);
      } finally {
        setBusy(cancelPinBtn, false);
      }
    });
  }

  return card({
    title: '访问安全（PIN）',
    desc: 'PIN 只保存在服务器，不会下发到浏览器',
    iconName: 'shield',
    actions: [badge(pinEnabled ? '已启用 PIN' : '未设置 PIN', pinEnabled ? 'ok' : 'warn', pinEnabled ? 'lock' : 'warn')],
    children: [
      h('p', { class: 'muted small', text: pinEnabled
        ? '已启用 PIN：打开中控台需输入 PIN 才能查看与操作。修改或取消 PIN 需要验证当前 PIN。'
        : '建议在正式使用前设置 PIN，防止同一局域网内其他人误操作打铃。' }),
      h('div', { class: 'form-grid' },
        currentInput ? formRow({ label: '当前 PIN', control: currentInput }) : null,
        h('div', { class: 'form-grid-2' },
          formRow({ label: '新 PIN', control: newInput, hint: '4–8 位数字' }),
          formRow({ label: '确认新 PIN', control: confirmInput }),
        ),
      ),
      h('div', { class: 'card-actions right' }, saveBtn, cancelPinBtn),
      h('p', { class: 'muted small', text: '忘记 PIN？先停止服务器，打开 data/state.json 把 settings.pinHash 改为空字符串，保存后重启服务端，再到「设置」重新设置（详见 docs/faq.md 第 8 节）。' }),
    ],
  });
}

/* ------------------------------------------------------------------ 备份 */

function backupCard(ctx) {
  const exportBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('download', 15), '导出备份');
  exportBtn.addEventListener('click', async () => {
    const res = await runAction(exportBtn, async () => {
      const blob = await downloadBackup();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `timemane-backup-${dateKey(new Date())}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      return true;
    });
    if (res) toast('备份文件已开始下载', { type: 'success' });
  });

  const fileInput = h('input', {
    type: 'file',
    accept: 'application/json,.json',
    hidden: true,
    onChange: async (event) => {
      const file = event.target.files && event.target.files[0];
      event.target.value = '';
      if (!file) return;
      await importBackupFile(file, ctx);
    },
  });
  const importBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('upload', 15), '导入备份');
  importBtn.addEventListener('click', () => fileInput.click());

  return card({
    title: '数据备份',
    desc: '作息表、铃声、音箱、日历、日志与设置',
    iconName: 'database',
    children: [
      h('p', { class: 'muted small', text: '备份为 JSON 文件，包含除 PIN 之外的全部数据。导入会整体替换当前数据，请谨慎操作。' }),
      h('div', { class: 'backup-actions' }, exportBtn, importBtn, fileInput),
    ],
  });
}

async function importBackupFile(file, ctx) {
  let parsed;
  try {
    const text = await file.text();
    parsed = JSON.parse(text);
  } catch {
    toast('文件不是有效的 JSON', { type: 'error' });
    return;
  }
  const backupState = parsed && parsed.state ? parsed.state : parsed;
  if (!backupState || typeof backupState !== 'object' || !Array.isArray(backupState.schedules)) {
    toast('备份文件格式不正确（缺少 schedules）', { type: 'error' });
    return;
  }
  const ok = await openModal({
    title: '确认导入备份',
    size: 'sm',
    content: h('div', { class: 'confirm-content' },
      h('div', { class: 'confirm-icon warn' }, icon('warn', 24)),
      h('div', { class: 'confirm-lines' },
        h('p', { class: 'confirm-message', text: '导入将整体替换当前全部数据，确定继续吗？' }),
        h('p', { class: 'confirm-detail', text: `文件：${file.name} · 作息表 ${backupState.schedules.length} 条` }),
      ),
    ),
    actions: [
      { label: '取消', variant: 'ghost' },
      {
        label: '确认导入',
        variant: 'primary',
        onClick: async () => {
          try {
            const res = await api.importBackup(backupState);
            if (res && res.state) applySnapshot(res, 'mutation');
            toast('备份已导入，数据已恢复', { type: 'success' });
            if (ctx.reconnectEvents) ctx.reconnectEvents();
            ctx.rerender();
          } catch (error) {
            toastError(error);
          }
        },
      },
    ],
  });
}

/* ------------------------------------------------------------- 服务器信息 */

function serverCard(state, runtime, health, ctx) {
  const server = runtime?.server || {};
  const lanIp = server.lanIp || '';
  const port = server.port || 8787;
  const lanUrl = lanIp ? `http://${lanIp}:${port}` : location.origin;
  const localUrl = `http://127.0.0.1:${port}`;
  const mdnsHost = server.mdnsHost || '';
  const extraPorts = Array.isArray(server.extraPorts) ? server.extraPorts : [];
  const friendlyUrl = mdnsHost ? `http://${mdnsHost}${extraPorts.includes(80) ? '' : `:${port}`}` : '';
  const friendlyHint = friendlyUrl
    ? `好记地址（同一 WiFi 的电脑/手机直接输入）${extraPorts.includes(80) ? `，也可用 http://${mdnsHost}:${port}` : ''}`
    : '';
  const clients = runtimeClientsSafe(runtime);
  const platform = detectPlatform();
  const clientId = getClientId();

  const copyRow = (url, label, iconName) => {
    const input = h('input', { class: 'input', type: 'text', readonly: '', value: url, 'aria-label': label });
    const copyBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('copy', 15), '复制');
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(url);
      toast(ok ? `${label}已复制` : '复制失败，请手动选择地址', { type: ok ? 'success' : 'warn' });
    });
    return h('div', { class: 'lan-url' }, icon(iconName, 18), input, copyBtn);
  };

  const refreshBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('refresh', 15), '刷新');
  refreshBtn.addEventListener('click', async () => {
    const res = await runAction(refreshBtn, () => api.health());
    if (!res) return;
    setHealth(res);
    toast('服务器信息已刷新', { type: 'success' });
  });

  const infoRow = (iconName, label, value) => h('div', { class: 'info-row' },
    h('span', { class: 'info-label' }, icon(iconName, 15), h('span', { text: label })),
    h('span', { class: 'info-value', text: value || '—' }),
  );
  const serverClockRow = h('div', { class: 'info-row' },
    h('span', { class: 'info-label' }, icon('clock', 15), h('span', { text: '服务器时间' })),
    h('span', { class: 'info-value mono', dataset: { serverClock: '' }, text: (() => {
      const d = new Date(serverNow());
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    })() }),
  );

  return card({
    title: '服务器信息',
    desc: '手机访问请在浏览器输入下方地址（需与电脑连接同一 WiFi）',
    iconName: 'server',
    actions: [refreshBtn],
    children: [
      h('div', { class: 'lan-box' },
        copyRow(lanUrl, '局域网地址', 'wifi'),
        friendlyUrl ? copyRow(friendlyUrl, '好记地址', 'link') : null,
        h('p', { class: 'muted small', text: friendlyHint ? `${friendlyHint} · 本机访问：${localUrl}` : `本机访问：${localUrl} · 手机需与电脑连接同一 WiFi` }),
      ),
      h('div', { class: 'info-grid' },
        infoRow('server', '项目版本', `v${server.version || health?.version || '1.0.0'}`),
        serverClockRow,
        infoRow('settings', '运行时长', server.uptimeMs ? fmtDuration(server.uptimeMs) : health?.uptimeMs ? fmtDuration(health.uptimeMs) : '—'),
        infoRow('desktop', '服务器系统', `${server.platform || '—'} · Node ${server.node || '—'}`),
        infoRow('wifi', '局域网 IP', lanIp || '未检测到'),
        infoRow('link', '本地域名', mdnsHost || '未启用（可直接用 IP 访问）'),
        infoRow('sync', '实时同步', store.sseStatus === 'online' ? '已连接（SSE）' : store.sseStatus === 'connecting' ? '同步中…' : '离线'),
        infoRow('phone', '本机客户端', `${detectClientName()} · ${clientId.slice(0, 12)}`),
      ),
      h('div', { class: 'client-section' },
        h('div', { class: 'client-section-title' }, icon('android', 15), '在线中控台设备'),
        clients.length
          ? h('div', { class: 'client-list' }, clients.map((client) => h('div', { class: 'client-row' },
            h('span', { class: 'client-icon' }, icon(platformIconName(client.platform), 18)),
            h('span', { class: 'client-info' },
              h('span', { class: 'client-name', text: client.name || client.platform || '中控台' }),
              h('span', { class: 'client-sub', text: `${platformLabel(client.platform)}${client.ip ? ` · ${client.ip}` : ''} · ${client.lastSeenAt ? fmtRelative(client.lastSeenAt, serverNow()) : '在线'}` }),
            ),
            (client.clientId || client.id) === clientId ? badge('本机', 'info') : badge('在线', 'ok'),
          )))
          : h('p', { class: 'muted small', text: '暂无其它在线设备' }),
      ),
    ],
  });
}

/* ------------------------------------------------------------------ 关于 */

function aboutCard(health) {
  return card({
    title: '关于 TimeMane',
    iconName: 'info',
    children: [
      h('div', { class: 'about-brand' },
        h('span', { class: 'about-logo' }, icon('bell', 22)),
        h('div', {},
          h('strong', { text: 'TimeMane 校园铃声中控台' }),
          h('p', { class: 'muted small', text: `版本 v${health?.version || '1.0.0'} · 纯局域网运行，无云端依赖` }),
        ),
      ),
      h('ul', { class: 'about-list' },
        h('li', { text: '数据保存在服务器 data/state.json，浏览器不存储业务数据。' }),
        h('li', { text: '同一 WiFi 下可用好记地址 http://timemane.local 打开（Windows 与 Android 12+ 原生支持）。' }),
        h('li', { text: '手机上不需要装 APK：浏览器菜单 →「添加到主屏幕」，即可获得桌面图标、全屏打开（本项目是 PWA）；电脑 Chrome 地址栏右侧也能「安装」。' }),
        h('li', { text: 'Windows 上可以双击 TimeMane.exe（内置 Node.js 运行时，不用另装 Node）或用 start-windows.bat 启动。' }),
        h('li', { text: '定时打铃需要服务器保持运行，建议设置开机自启（TimeMane.exe --autostart）。' }),
        h('li', { text: '所有铃声与界面资源均本地化，断网也能打开中控台界面。' }),
      ),
    ],
  });
}

/* ==========================================================================
   正式铃（v1.9）
   ========================================================================== */

function formalBellCard(settings, ctx) {
  const formal = settings.formalBell || {};
  const runtime = getRuntime();
  const todayFormal = runtime?.today?.formal;
  const state = getState();
  const bells = state?.bells || [];
  const enabled = formal.enabled !== false;
  const rawOffset = Number(formal.offsetMinutes);
  const offset = Number.isFinite(rawOffset) ? Math.min(15, Math.max(1, Math.round(rawOffset))) : 2;
  const bellId = formal.bellId || 'builtin-formal';
  const volume = formal.volume === null || formal.volume === undefined ? null : Number(formal.volume);
  const globalVolume = Number.isFinite(Number(settings.defaultVolume)) ? Number(settings.defaultVolume) : 60;

  const enableSwitch = switchField({
    label: '启用正式铃',
    desc: '每条「上课」日程响后，自动再响一次正式铃',
    checked: enabled,
  });

  const offsetSelect = selectControl(
    Array.from({ length: 15 }, (_, index) => ({ value: String(index + 1), label: `延后 ${index + 1} 分钟` })),
    String(offset),
    {},
  );

  let followVolume = volume === null;
  const volumeLabel = h('span', {
    class: 'range-value',
    text: followVolume ? `跟随日程 ${globalVolume}%` : `${volume}%`,
  });
  const volumeSlider = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(followVolume ? globalVolume : volume),
    disabled: followVolume ? '' : null,
    'aria-label': '正式铃音量',
    onInput: (event) => {
      followVolume = false;
      volumeLabel.textContent = `${event.target.value}%`;
    },
  });

  const bellSelect = selectControl(
    bells.map((bell) => ({ value: bell.id, label: bell.name })),
    bellId,
    {},
  );
  const auditionBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('volume', 15), '试听');
  auditionBtn.addEventListener('click', async () => {
    const bell = bells.find((item) => item.id === bellSelect.value);
    if (!bell) {
      toast('铃声库里没有该铃声', { type: 'warn' });
      return;
    }
    try {
      await auditionBell(bell, {
        preferMp3: settings.preferMp3 !== false,
        volume: followVolume ? globalVolume : Number(volumeSlider.value),
      });
    } catch (error) {
      toastError(error);
    }
  });

  const followSwitch = switchField({
    label: '跟随所属日程音量',
    desc: '开启后正式铃沿用上课日程/全局默认音量',
    checked: followVolume,
    onChange: (event) => {
      followVolume = event.target.checked;
      volumeSlider.disabled = followVolume;
      if (followVolume) {
        volumeSlider.value = String(globalVolume);
        volumeLabel.textContent = `跟随日程 ${globalVolume}%`;
      } else {
        volumeLabel.textContent = `${volumeSlider.value}%`;
      }
    },
  });

  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '保存正式铃');
  saveBtn.addEventListener('click', async () => {
    const payload = {
      enabled: enableSwitch.querySelector('input').checked,
      offsetMinutes: Number(offsetSelect.value),
      bellId: bellSelect.value,
      volume: followVolume ? null : Number(volumeSlider.value),
    };
    setBusy(saveBtn, true);
    try {
      const res = await api.patchSettings({ formalBell: payload });
      if (res && res.state) applySnapshot(res, 'mutation');
      toast('正式铃设置已保存', { type: 'success' });
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  });

  // 今日派生情况（来自 runtime.today.formal）
  const infoParts = [];
  if (enabled) {
    infoParts.push(`今日派生 ${Number(todayFormal?.count) || 0} 条正式铃`);
  } else {
    infoParts.push('正式铃已关闭：到点只响上课铃');
  }
  const skipped = Array.isArray(todayFormal?.skipped) ? todayFormal.skipped : [];
  if (skipped.length) {
    infoParts.push(`跳过 ${skipped.length} 条：${skipped.slice(0, 2).map((item) => `${item.name || '日程'}（${item.reason || '冲突'}）`).join('；')}`);
  }

  return card({
    title: '正式铃',
    desc: '每条「上课」日程后自动补响一次正式铃，作息表无需手动添加',
    iconName: 'bell',
    className: 'formal-card',
    actions: [badge(enabled ? '已启用' : '已关闭', enabled ? 'ok' : 'neutral')],
    children: [
      h('div', { class: 'switch-list' }, enableSwitch),
      h('div', { class: 'form-grid-2' },
        formRow({ label: '延后时间', control: offsetSelect, hint: '每节「上课」铃声后 N 分钟再响一次' }),
        formRow({
          label: '正式铃铃声',
          control: h('div', { class: 'inline-field' }, bellSelect, auditionBtn),
          hint: '默认使用内置「正式铃」音效',
        }),
      ),
      h('div', { class: 'form-section' },
        h('div', { class: 'form-section-title', text: '正式铃音量' }),
        h('div', { class: 'volume-control' }, volumeSlider, volumeLabel),
        followSwitch,
      ),
      h('p', { class: 'muted small', text: '调度器会自动派生正式铃：作息表里看不到、也不需要手动添加；关闭后只响上课铃。' }),
      h('p', { class: 'muted small', text: infoParts.join(' · ') }),
      h('div', { class: 'card-actions right' }, saveBtn),
    ],
  });
}

/* ==========================================================================
   AI 调整课表（v1.9）
   ========================================================================== */

function ensureAiStatus(ctx) {
  if (aiStatusCache || aiStatusRequested || aiStatusFailed) return;
  aiStatusRequested = true;
  api.aiStatus()
    .then((data) => {
      aiStatusCache = data || null;
      aiStatusRequested = false;
      ctx.rerender();
    })
    .catch(() => {
      aiStatusRequested = false;
      aiStatusFailed = true;
    });
}

async function refreshAiStatus() {
  try {
    aiStatusCache = await api.aiStatus();
    aiStatusFailed = false;
  } catch {
    aiStatusFailed = true;
  }
}

function aiStatusView(status) {
  if (aiTestResult) {
    return aiTestResult.ok
      ? { tone: 'ok', iconName: 'ok', text: `连接正常：${aiTestResult.message || '测试通过'}` }
      : { tone: 'danger', iconName: 'error', text: `测试失败：${aiTestResult.message || '请检查接口地址、模型名与 API Key'}` };
  }
  if (aiStatusFailed) {
    return { tone: 'warn', iconName: 'warn', text: 'AI 服务状态不可用，解析时会回退到本地规则（不联网）' };
  }
  if (!status) return { tone: 'neutral', iconName: 'clock', text: '正在读取 AI 配置…' };
  if (!status.enabled) return { tone: 'neutral', iconName: 'moon', text: '已关闭：解析使用本地规则（不联网）' };
  if (!status.hasKey) return { tone: 'warn', iconName: 'warn', text: '未配置 API Key：解析使用本地规则（不联网）' };
  if (!status.baseUrl || !status.model) return { tone: 'warn', iconName: 'warn', text: '缺少 Base URL 或模型名，请补全后保存' };
  return { tone: 'ok', iconName: 'ok', text: `已就绪：${status.model}${status.baseUrl ? ` · ${status.baseUrl}` : ''}` };
}

function aiSettingsCard(settings, ctx) {
  ensureAiStatus(ctx);
  const ai = settings.ai || {};
  const status = aiStatusCache;
  const hasKey = Boolean(status?.hasKey);
  const enabled = ai.enabled === true;
  const baseUrl = ai.baseUrl || status?.baseUrl || 'https://api.deepseek.com';
  const model = ai.model || status?.model || 'deepseek-chat';

  const enableSwitch = switchField({
    label: '启用 AI 解析',
    desc: '关闭时「AI 调整课表」会自动回退到本地规则（不联网）',
    checked: enabled,
  });

  const baseUrlInput = h('input', {
    class: 'input',
    type: 'url',
    value: baseUrl,
    placeholder: 'https://api.deepseek.com',
    autocomplete: 'off',
  });
  const modelInput = h('input', {
    class: 'input',
    type: 'text',
    value: model,
    placeholder: 'deepseek-chat',
    autocomplete: 'off',
  });
  const keyInput = h('input', {
    class: 'input',
    type: 'password',
    value: '',
    placeholder: hasKey ? '已配置（留空表示不修改）' : '未配置，留空将使用本地规则',
    autocomplete: 'new-password',
  });

  const statusView = aiStatusView(status);
  const statusLine = h('div', { class: `ai-status-line is-${statusView.tone}` },
    icon(statusView.iconName, 15),
    h('span', { text: statusView.text }),
  );

  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '保存 AI 设置');
  saveBtn.addEventListener('click', async () => {
    const patch = {
      enabled: enableSwitch.querySelector('input').checked,
      baseUrl: baseUrlInput.value.trim(),
      model: modelInput.value.trim(),
    };
    const apiKey = keyInput.value.trim();
    if (apiKey) patch.apiKey = apiKey;
    setBusy(saveBtn, true);
    try {
      const res = await api.aiUpdateSettings(patch);
      if (res && res.state) applySnapshot(res, 'mutation');
      aiTestResult = null;
      await refreshAiStatus();
      toast('AI 设置已保存', { type: 'success' });
      ctx.rerender();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  });

  const testBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('discover', 15), '测试连接');
  testBtn.addEventListener('click', async () => {
    const apiKey = keyInput.value.trim();
    if (!hasKey && !apiKey) {
      toast('请先填写 API Key 并保存，再测试连接', { type: 'warn' });
      keyInput.focus();
      return;
    }
    setBusy(testBtn, true);
    aiTestResult = null;
    try {
      const res = await api.aiTest();
      const ok = !(res && res.ok === false);
      aiTestResult = {
        ok,
        message: (res && (res.message || res.detail)) || (ok ? '连接成功' : '连接失败'),
      };
      toast(ok ? '连接测试成功' : '连接测试失败', {
        type: ok ? 'success' : 'error',
        detail: ok ? '' : aiTestResult.message,
      });
    } catch (error) {
      aiTestResult = { ok: false, message: error?.message || '测试失败' };
      toastError(error);
    } finally {
      setBusy(testBtn, false);
      ctx.rerender();
    }
  });

  const clearKeyBtn = h('button', { class: 'btn btn-danger btn-sm', type: 'button' }, icon('trash', 15), '清除 Key');
  clearKeyBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清除 API Key',
      message: '清除后 AI 解析会回退到本地规则（不联网），确定继续吗？',
      confirmText: '清除 Key',
      danger: true,
    });
    if (!ok) return;
    setBusy(clearKeyBtn, true);
    try {
      const res = await api.aiUpdateSettings({ apiKey: '' });
      if (res && res.state) applySnapshot(res, 'mutation');
      aiTestResult = null;
      await refreshAiStatus();
      toast('API Key 已清除', { type: 'warn' });
      ctx.rerender();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(clearKeyBtn, false);
    }
  });

  return card({
    title: 'AI 调整课表',
    desc: '配置 OpenAI 兼容接口，用一句话改课表（Key 只保存在服务器）',
    iconName: 'edit',
    className: 'ai-settings-card',
    actions: [badge(status?.configured ? '已配置' : '未配置', status?.configured ? 'ok' : 'neutral')],
    children: [
      h('div', { class: 'switch-list' }, enableSwitch),
      h('div', { class: 'form-grid' },
        formRow({ label: 'Base URL', control: baseUrlInput, hint: 'OpenAI 兼容接口地址，例如 DeepSeek / 通义 / 本地 Ollama' }),
        formRow({ label: '模型名', control: modelInput, hint: '例如 deepseek-chat、qwen-plus' }),
        formRow({
          label: 'API Key',
          control: h('div', { class: 'ai-key-row' }, keyInput, clearKeyBtn),
          hint: hasKey
            ? '服务器已保存 Key，前端不会拿到明文；留空表示不修改'
            : '未配置时用本地规则解析；Key 只保存在服务器 data/ai.json',
        }),
      ),
      statusLine,
      h('div', { class: 'card-actions right' }, testBtn, saveBtn),
      h('p', { class: 'muted small', text: '隐私提示：解析指令时会发送到你填写的接口；不填 Key 时用本地规则，不联网。' }),
    ],
  });
}
