/**
 * 音箱页
 * SSDP 发现、手动 IP 探测添加、在线状态、启用/音量/测试/删除
 */

import { h, fmtRelative, fmtShortDateTime } from '../util.js';
import { icon } from '../icons.js';
import { api } from '../api.js';
import { getState, getRuntime, applySnapshot, serverNow } from '../store.js';
import { speakerStatus } from '../model.js';
import {
  badge,
  card,
  confirmDialog,
  emptyState,
  formRow,
  openModal,
  pageHead,
  runAction,
  setBusy,
  switchField,
  toast,
  toastError,
  toastResults,
} from '../ui.js';

export const id = 'speakers';
export const title = '音箱';

const discoverState = { busy: false, found: null, error: '', tookMs: 0 };

export function render(view, ctx) {
  const state = getState();
  const runtime = getRuntime();
  view.innerHTML = '';
  if (!state) return;

  const speakers = state.speakers || [];

  view.append(...[
    pageHead({
      title: '音箱',
      desc: '局域网 DLNA 音箱（小爱同学需开启「DLNA 音乐播放」）',
      actions: [
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => openManualAddDialog(ctx) }, icon('plus', 16), '手动添加'),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => discover(ctx) }, icon('discover', 16), discoverState.busy ? '正在扫描…' : '发现音箱'),
      ],
    }),
    discoverPanel(state, ctx),
    speakers.length
      ? h('div', { class: 'speaker-grid' }, speakers.map((speaker) => speakerCard(speaker, state, runtime, ctx)))
      : card({
        children: [emptyState({
          iconName: 'speaker',
          title: '还没有音箱',
          desc: '点击「发现音箱」自动扫描局域网内的小爱音箱；也可以在音箱背面找到 IP 后手动添加。',
          actionLabel: '发现音箱',
          onAction: () => discover(ctx),
        })],
      }),
    helpCard(),
  ].filter(Boolean));
}

/* ------------------------------------------------------------------ 发现区 */

function discoverPanel(state, ctx) {
  if (!discoverState.busy && !discoverState.found && !discoverState.error) return null;

  let body;
  if (discoverState.busy) {
    body = h('div', { class: 'discover-loading' },
      h('span', { class: 'spinner' }),
      h('span', { text: '正在向局域网广播 SSDP 查找 DLNA 音箱，约需 3–5 秒…' }),
    );
  } else if (discoverState.error) {
    body = h('div', { class: 'discover-error' },
      icon('warn', 18),
      h('span', { text: discoverState.error }),
    );
  } else if (discoverState.found && discoverState.found.length) {
    const existing = new Set((state.speakers || []).map((s) => `${s.host}:${s.port || ''}`));
    body = h('div', { class: 'discover-list' }, discoverState.found.map((found) => {
      const key = `${found.host}:${found.port || ''}`;
      const added = existing.has(key);
      const addBtn = h('button', {
        class: 'btn btn-primary btn-sm',
        type: 'button',
        disabled: added ? '' : null,
      }, icon(added ? 'check' : 'plus', 15), added ? '已添加' : '一键添加');
      addBtn.addEventListener('click', async () => {
        const res = await runAction(addBtn, () => api.addSpeaker({
          name: found.friendlyName || found.modelName || '小爱音箱',
          host: found.host,
          port: found.port,
          descriptionUrl: found.descriptionUrl,
          udn: found.udn,
          model: found.modelName,
          location: '',
        }));
        if (!res) return;
        if (res.state) applySnapshot(res, 'mutation');
        toast(`已添加音箱「${found.friendlyName || found.host}」`, { type: 'success' });
      });
      return h('div', { class: 'discover-item' },
        h('span', { class: 'discover-icon' }, icon('speaker', 20)),
        h('div', { class: 'discover-info' },
          h('div', { class: 'discover-name' }, found.friendlyName || found.modelName || '未命名音箱', badge(found.modelName || 'DLNA', 'info')),
          h('div', { class: 'discover-meta', text: `${found.host}${found.port ? `:${found.port}` : ''}${found.udn ? ` · ${String(found.udn).slice(0, 24)}` : ''}` }),
        ),
        addBtn,
      );
    }));
  } else {
    body = h('div', { class: 'discover-empty' },
      icon('info', 18),
      h('span', { text: '没有发现音箱。请确认：音箱与服务器在同一 WiFi；小爱音箱 App 已开启「DLNA 音乐播放」；可尝试手动输入 IP 添加。' }),
    );
  }

  return h('section', { class: 'card discover-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'card-titles' },
        h('h3', { class: 'card-title' }, icon('discover', 18), h('span', { text: '发现结果' })),
        h('p', { class: 'card-desc', text: discoverState.tookMs ? `本次扫描耗时 ${(discoverState.tookMs / 1000).toFixed(1)} 秒` : 'SSDP 组播扫描' }),
      ),
      h('div', { class: 'card-actions' },
        h('button', {
          class: 'btn btn-ghost btn-sm',
          type: 'button',
          onClick: () => {
            discoverState.found = null;
            discoverState.error = '';
            ctx.rerender();
          },
        }, '收起'),
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => discover(ctx) }, icon('refresh', 15), '重新扫描'),
      ),
    ),
    h('div', { class: 'card-body' }, body),
  );
}

async function discover(ctx) {
  if (discoverState.busy) return;
  discoverState.busy = true;
  discoverState.error = '';
  discoverState.found = null;
  discoverState.tookMs = 0;
  ctx.rerender();
  try {
    const res = await api.discoverSpeakers(3500);
    discoverState.found = Array.isArray(res?.found) ? res.found : [];
    discoverState.tookMs = Number(res?.tookMs) || 0;
    if (!discoverState.found.length) {
      toast('没有发现可用音箱', { type: 'warn', detail: '请确认音箱已开启 DLNA 且与服务器在同一 WiFi' });
    } else {
      toast(`发现 ${discoverState.found.length} 个音箱`, { type: 'success' });
    }
  } catch (error) {
    discoverState.error = error?.message || '发现失败';
    toastError(error);
  } finally {
    discoverState.busy = false;
    ctx.rerender();
  }
}

/* ------------------------------------------------------------------ 音箱卡 */

function speakerCard(speaker, state, runtime, ctx) {
  const status = speakerStatus(runtime, speaker.id);
  const isLocal = speaker.protocol === 'local';
  const online = isLocal ? true : Boolean(status?.online);
  const checkedAt = status?.checkedAt ? fmtRelative(status.checkedAt, serverNow()) : '';

  const enableSwitch = switchField({
    label: '启用',
    checked: speaker.enabled !== false,
    onChange: async (event) => {
      const checkedValue = event.target.checked;
      event.target.disabled = true;
      try {
        const res = await api.updateSpeaker(speaker.id, { enabled: checkedValue });
        if (res && res.state) applySnapshot(res, 'mutation');
        toast(checkedValue ? `已启用「${speaker.name}」` : `已停用「${speaker.name}」`, { type: 'success' });
      } catch (error) {
        event.target.checked = !checkedValue;
        toastError(error);
      } finally {
        event.target.disabled = false;
      }
    },
  });

  const volumeValue = Number.isFinite(speaker.volume) ? speaker.volume : Number(state.settings?.defaultVolume ?? 60);
  const volumeLabel = h('span', { class: 'range-value', text: `${volumeValue}%` });
  const volumeInput = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(volumeValue),
    'aria-label': `${speaker.name} 音量`,
    onInput: (event) => { volumeLabel.textContent = `${event.target.value}%`; },
    onChange: async (event) => {
      const volume = Number(event.target.value);
      try {
        const res = await api.updateSpeaker(speaker.id, { volume });
        if (res && res.state) applySnapshot(res, 'mutation');
        // 同步设置硬件音量（失败不阻塞界面）
        api.speakerVolume(speaker.id, volume).catch((error) => toastError(error));
        toast(`「${speaker.name}」音量 ${volume}%`, { type: 'success' });
      } catch (error) {
        toastError(error);
      }
    },
  });

  const testBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('play', 15), '测试播放');
  testBtn.addEventListener('click', async () => {
    const res = await runAction(testBtn, () => api.testSpeaker(speaker.id));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    if (Array.isArray(res.results)) {
      toastResults(res.results, { successText: '测试播放' });
    } else {
      toast('已发送测试播放指令', { type: 'success' });
    }
  });

  const checkBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('refresh', 15), '检查在线');
  checkBtn.addEventListener('click', async () => {
    const res = await runAction(checkBtn, () => api.checkSpeaker(speaker.id));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toast(res.status?.online ? `「${speaker.name}」在线` : `「${speaker.name}」离线`, {
      type: res.status?.online ? 'success' : 'warn',
      detail: res.status?.detail || '',
    });
  });

  const editBtn = h('button', { class: 'icon-btn', type: 'button', title: '编辑名称/位置', 'aria-label': '编辑' }, icon('edit', 16));
  editBtn.addEventListener('click', () => openManualAddDialog(ctx, speaker));

  const deleteBtn = h('button', { class: 'icon-btn danger', type: 'button', title: '删除音箱', 'aria-label': '删除' }, icon('trash', 16));
  deleteBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '删除音箱',
      message: `确定删除「${speaker.name}」吗？`,
      detail: '删除后，引用了该音箱的日程会自动从目标中移除。',
      confirmText: '删除',
    });
    if (!ok) return;
    const res = await runAction(deleteBtn, () => api.deleteSpeaker(speaker.id));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toast('音箱已删除', { type: 'success' });
  });

  return h('div', { class: `speaker-card ${speaker.enabled === false ? 'is-disabled' : ''}`.trim() },
    h('div', { class: 'speaker-head' },
      h('div', { class: 'speaker-title' },
        h('span', { class: `status-dot ${online ? 'online' : 'offline'}`, title: online ? '在线' : '离线' }),
        h('span', { class: 'speaker-name', text: speaker.name }),
        isLocal ? badge('本机声卡', 'warn') : null,
      ),
      h('div', { class: 'speaker-head-actions' },
        badge(online ? '在线' : '离线', online ? 'ok' : 'danger'),
        h('span', { class: 'muted small', text: checkedAt ? `检测于 ${checkedAt}` : '' }),
      ),
    ),
    h('div', { class: 'speaker-info' },
      h('div', { class: 'speaker-info-row' }, icon('server', 14), h('span', { text: isLocal ? '服务器本机音频输出' : `${speaker.host || '未知 IP'}${speaker.port ? `:${speaker.port}` : ''}` })),
      h('div', { class: 'speaker-info-row' }, icon('speaker', 14), h('span', { text: [speaker.model, speaker.location].filter(Boolean).join(' · ') || '未填写位置' })),
      speaker.udn ? h('div', { class: 'speaker-info-row' }, icon('link', 14), h('span', { class: 'ellipsis', text: speaker.udn })) : null,
      status?.detail && !online ? h('div', { class: 'speaker-info-row warning' }, icon('warn', 14), h('span', { text: status.detail })) : null,
    ),
    h('div', { class: 'speaker-controls' },
      h('div', { class: 'speaker-volume' }, icon('volume', 16), volumeInput, volumeLabel),
      enableSwitch,
    ),
    h('div', { class: 'speaker-actions' }, testBtn, checkBtn, editBtn, deleteBtn),
  );
}

/* ------------------------------------------------------------ 手动添加/编辑 */

function openManualAddDialog(ctx, existing = null) {
  const isEdit = Boolean(existing && existing.id);
  const hostInput = h('input', {
    class: 'input',
    type: 'text',
    inputmode: 'decimal',
    placeholder: '例如 192.168.1.20',
    value: existing?.host || '',
    disabled: isEdit ? '' : null,
    autocomplete: 'off',
  });
  const portInput = h('input', {
    class: 'input',
    type: 'number',
    min: '1',
    max: '65535',
    placeholder: '9999',
    value: existing?.port ? String(existing.port) : '9999',
    disabled: isEdit ? '' : null,
  });
  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '30',
    placeholder: '例如：教学楼A-小爱',
    value: existing?.name || '',
    autocomplete: 'off',
  });
  const locationInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '60',
    placeholder: '例如：教学楼A 一楼走廊',
    value: existing?.location || '',
    autocomplete: 'off',
  });
  const probeResult = h('div', { class: 'probe-result', hidden: true });

  const content = h('div', { class: 'form-grid' },
    isEdit ? null : h('p', { class: 'muted small', text: '手动添加前建议先点「探测设备」，确认该 IP 是 DLNA 音箱；探测成功后会自动填入名称。' }),
    h('div', { class: 'form-grid-2' },
      formRow({ label: '音箱 IP 地址', control: hostInput, required: true }),
      formRow({ label: '端口', control: portInput, hint: '常见为 9999，也可尝试 8080 / 49152' }),
    ),
    !isEdit ? h('div', { class: 'probe-row' },
      (() => {
        const btn = h('button', { class: 'btn btn-ghost', type: 'button' }, icon('discover', 16), '探测设备');
        btn.addEventListener('click', async () => {
          const host = hostInput.value.trim();
          if (!host) {
            toast('请先填写 IP 地址', { type: 'warn' });
            hostInput.focus();
            return;
          }
          setBusy(btn, true);
          probeResult.hidden = true;
          try {
            const port = Number(portInput.value) || undefined;
            const res = await api.probeSpeaker(host, port);
            const found = res?.found;
            if (!found) {
              probeResult.hidden = false;
              probeResult.className = 'probe-result is-warn';
              probeResult.innerHTML = '';
              probeResult.append(icon('warn', 16), h('span', { text: '该地址未识别到 DLNA 渲染器，请确认小爱 DLNA 已开启或更换端口重试。' }));
              return;
            }
            if (found.friendlyName && !nameInput.value.trim()) nameInput.value = found.friendlyName;
            if (found.port) portInput.value = String(found.port);
            probeResult.hidden = false;
            probeResult.className = 'probe-result is-ok';
            probeResult.innerHTML = '';
            probeResult.append(icon('ok', 16), h('span', { text: `识别成功：${found.friendlyName || found.modelName || 'DLNA 设备'}${found.descriptionUrl ? ` · ${found.descriptionUrl}` : ''}` }));
            const ok = await confirmDialog({
              title: '探测成功',
              message: `识别到「${found.friendlyName || found.modelName || 'DLNA 音箱'}」，是否立即添加？`,
              confirmText: '立即添加',
              danger: false,
            });
            if (ok) {
              await save({ probe: found });
            }
          } catch (error) {
            toastError(error);
          } finally {
            setBusy(btn, false);
          }
        });
        return btn;
      })(),
    ) : null,
    formRow({ label: '显示名称', control: nameInput, required: true }),
    formRow({ label: '安装位置', control: locationInput }),
  );

  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), isEdit ? '保存' : '添加音箱');
  const modal = openModal({
    title: isEdit ? '编辑音箱' : '手动添加音箱',
    subtitle: isEdit ? `${existing.host || ''}${existing.port ? `:${existing.port}` : ''}` : '适用于 SSDP 发现不到的情况',
    content,
    footer: h('div', { class: 'modal-actions' }, cancelBtn, saveBtn),
    size: 'md',
  });
  cancelBtn.addEventListener('click', () => modal.close());

  async function save(extra = {}) {
    const name = nameInput.value.trim();
    const host = hostInput.value.trim();
    if (!isEdit && !host) {
      toast('请填写音箱 IP 地址', { type: 'warn' });
      hostInput.focus();
      return;
    }
    if (!name) {
      toast('请填写音箱名称', { type: 'warn' });
      nameInput.focus();
      return;
    }
    setBusy(saveBtn, true);
    try {
      let res;
      if (isEdit) {
        res = await api.updateSpeaker(existing.id, { name, location: locationInput.value.trim() });
      } else {
        const payload = {
          name,
          host,
          location: locationInput.value.trim(),
          port: Number(portInput.value) || 9999,
        };
        if (existing) {
          payload.id = existing.id;
        }
        if (extra.probe) {
          payload.descriptionUrl = extra.probe.descriptionUrl;
          payload.udn = extra.probe.udn;
          payload.model = extra.probe.modelName || extra.probe.model;
        }
        res = await api.addSpeaker(payload);
      }
      if (res && res.state) applySnapshot(res, 'mutation');
      toast(isEdit ? '音箱已保存' : '音箱已添加', { type: 'success' });
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  }

  saveBtn.addEventListener('click', () => save());
  hostInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      save();
    }
  });
}

/* -------------------------------------------------------------------- 帮助 */

function helpCard() {
  const helpBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('info', 15), '如何开启小爱 DLNA？');
  helpBtn.addEventListener('click', () => openModal({
    title: '如何让小爱音箱支持打铃',
    size: 'md',
    content: h('div', { class: 'help-content' },
      h('p', { text: 'TimeMane 通过 DLNA/UPnP 协议把铃声推送到音箱，需要音箱与服务器在同一 WiFi，且开启 DLNA 播放功能。' }),
      h('ol', { class: 'help-steps' },
        h('li', { text: '打开「小爱音箱」App，进入「我的」页面。' }),
        h('li', { text: '找到「DLNA 音乐播放」并开启（部分型号显示为「局域网音乐播放」）。' }),
        h('li', { text: '确认手机、电脑、音箱连接同一个 WiFi（同一网段，不要使用访客网络）。' }),
        h('li', { text: '回到本页点击「发现音箱」，识别后一键添加即可。' }),
      ),
      h('p', { class: 'muted small', text: '支持型号：小米 AI 音箱、小爱音箱、小爱音箱 Pro、小爱音箱 Art、小爱音箱 HD 等。注意：2025 年新款「Xiaomi 智能音箱 Pro」已取消 DLNA，无法通过本方式播放。' }),
      h('p', { class: 'muted small', text: '如果发现失败：检查路由器是否开启 AP 隔离 / 组播过滤，或手动输入音箱 IP（端口一般 9999）后点击「探测设备」。' }),
    ),
    actions: [{ label: '知道了', variant: 'primary' }],
  }));
  return h('section', { class: 'card help-card' },
    h('div', { class: 'help-row' },
      h('span', { class: 'help-icon' }, icon('info', 20)),
      h('div', { class: 'help-text' },
        h('strong', { text: '小爱音箱需要开启 DLNA' }),
        h('p', { text: '在小爱音箱 App → 我的 → DLNA 音乐播放中开启。开启后同一 WiFi 下的中控台才能发现并推送铃声。' }),
      ),
      helpBtn,
    ),
  );
}
