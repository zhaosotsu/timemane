/**
 * 铃声库页
 * 内置铃声试听/音箱试播；上传自定义音频（进度）；改名、删除
 */

import { h, daysChipText, fmtDuration, fmtBytes, fmtShortDateTime, hmToMinutes } from '../util.js';
import { icon } from '../icons.js';
import { api, uploadBell } from '../api.js';
import { getState, applySnapshot } from '../store.js';
import { bellLabel, SCHEDULE_TYPE_LABEL } from '../model.js';
import {
  badge,
  card,
  closePopover,
  confirmDialog,
  emptyState,
  formRow,
  openModal,
  openPopover,
  pageHead,
  runAction,
  setBusy,
  toast,
  toastError,
  toastResults,
} from '../ui.js';
import { auditionBell, isAuditionPlaying, currentAuditionBellId } from '../audio.js';

export const id = 'bells';
export const title = '铃声库';

const ACCEPTED_EXT = ['mp3', 'wav', 'm4a', 'ogg', 'flac'];
const MAX_SIZE = 20 * 1024 * 1024;
const uploadState = { busy: false, progress: 0, fileName: '' };

export function render(view, ctx) {
  const state = getState();
  view.innerHTML = '';
  if (!state) return;

  const bells = (state.bells || []).slice().sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'builtin' ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), 'zh-CN');
  });
  const builtinBells = bells.filter((bell) => bell.kind === 'builtin');
  const uploadBells = bells.filter((bell) => bell.kind !== 'builtin');

  view.append(
    pageHead({
      title: '铃声库',
      desc: `内置铃声 ${builtinBells.length} 个 · 自定义音频 ${uploadBells.length} 个 · 点卡片上的「适用于」可直接指定哪些日程用这个铃声`,
      actions: [
        h('button', {
          class: 'btn btn-primary',
          type: 'button',
          onClick: () => document.getElementById('bell-file-input')?.click(),
        }, icon('upload', 16), '上传音频'),
      ],
    }),
    uploadCard(state, ctx),
    card({
      title: '内置铃声',
      desc: '随程序提供，可改名、试听、指定适用的日程，不可删除',
      iconName: 'bell',
      className: 'bells-card',
      children: builtinBells.length
        ? [h('div', { class: 'bell-grid' }, builtinBells.map((bell) => bellCard(bell, state, ctx, true)))]
        : [emptyState({ iconName: 'bell', title: '没有内置铃声', desc: '内置音频文件可能未随程序部署，请联系管理员检查 assets/bells。', compact: true })],
    }),
    card({
      title: '自定义铃声',
      desc: '上传的音频，可改名、指定适用的日程，或删除',
      iconName: 'music',
      className: 'bells-card',
      children: uploadBells.length
        ? [h('div', { class: 'bell-grid' }, uploadBells.map((bell) => bellCard(bell, state, ctx, false)))]
        : [emptyState({
          iconName: 'music',
          title: '还没有自定义铃声',
          desc: '上传校歌、眼保健操音乐等音频文件，即可在作息表中使用。',
          actionLabel: '选择文件上传',
          onAction: () => document.getElementById('bell-file-input')?.click(),
        })],
    }),
  );
}

/* ------------------------------------------------------------------ 上传区 */

function uploadCard(state, ctx) {
  const fileInput = h('input', {
    type: 'file',
    id: 'bell-file-input',
    accept: `.${ACCEPTED_EXT.join(',.')},audio/*`,
    hidden: true,
    onChange: (event) => {
      const file = event.target.files && event.target.files[0];
      event.target.value = '';
      if (file) handleUpload(file, ctx);
    },
  });

  const progressFill = h('span', { class: 'upload-progress-fill', style: { width: `${uploadState.progress}%` } });
  const progressBar = h('div', { class: 'upload-progress', hidden: uploadState.busy ? null : true },
    h('div', { class: 'upload-progress-head' },
      icon('upload', 15),
      h('span', { class: 'upload-file-name', text: uploadState.fileName || '正在上传…' }),
      h('span', { class: 'upload-percent', text: `${uploadState.progress}%` }),
    ),
    h('div', { class: 'progress-track' }, progressFill),
  );

  const dropzone = h('div', {
    class: `dropzone ${uploadState.busy ? 'is-busy' : ''}`.trim(),
    role: 'button',
    tabindex: '0',
    'aria-label': '上传音频文件',
    onClick: () => {
      if (!uploadState.busy) fileInput.click();
    },
    onKeydown: (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && !uploadState.busy) {
        event.preventDefault();
        fileInput.click();
      }
    },
  },
  h('div', { class: 'dropzone-icon' }, icon(uploadState.busy ? 'upload' : 'music', 28)),
  h('div', { class: 'dropzone-title', text: uploadState.busy ? '正在上传，请稍候…' : '拖拽音频到此处，或点击选择文件' }),
  h('div', { class: 'dropzone-desc', text: `支持 ${ACCEPTED_EXT.join(' / ')}，单个文件不超过 20MB；上传后自动出现在自定义铃声列表` }),
  );

  ['dragenter', 'dragover'].forEach((type) => {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      if (!uploadState.busy) dropzone.classList.add('is-drag');
    });
  });
  ['dragleave', 'drop'].forEach((type) => {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove('is-drag');
    });
  });
  dropzone.addEventListener('drop', (event) => {
    if (uploadState.busy) return;
    const file = event.dataTransfer?.files?.[0];
    if (file) handleUpload(file, ctx);
  });

  return h('section', { class: 'card upload-card' }, h('div', { class: 'card-body' }, dropzone, progressBar, fileInput));
}

async function handleUpload(file, ctx) {
  if (uploadState.busy) return;
  const ext = String(file.name || '').split('.').pop().toLowerCase();
  if (!ACCEPTED_EXT.includes(ext)) {
    toast(`不支持的文件格式 .${ext}`, { type: 'error', detail: `请使用 ${ACCEPTED_EXT.join(' / ')} 格式` });
    return;
  }
  if (file.size > MAX_SIZE) {
    toast('文件过大', { type: 'error', detail: `当前 ${fmtBytes(file.size)}，最大支持 20MB` });
    return;
  }
  uploadState.busy = true;
  uploadState.progress = 0;
  uploadState.fileName = file.name;
  ctx.rerender();

  try {
    const res = await uploadBell(file, {
      onProgress: (percent) => {
        uploadState.progress = percent;
        const fill = document.querySelector('.upload-progress-fill');
        const text = document.querySelector('.upload-percent');
        if (fill) fill.style.width = `${percent}%`;
        if (text) text.textContent = `${percent}%`;
      },
    });
    if (res && res.state) applySnapshot(res, 'mutation');
    toast(`已上传「${res?.bell?.name || file.name}」`, { type: 'success' });
  } catch (error) {
    toastError(error);
  } finally {
    uploadState.busy = false;
    uploadState.progress = 0;
    uploadState.fileName = '';
    ctx.rerender();
  }
}

/* ------------------------------------------------------------ 使用情况 */

/** 正在使用某个铃声的作息日程 */
function schedulesUsing(state, bellId) {
  return (state.schedules || []).filter((schedule) => schedule.bellId === bellId);
}

/** 卡片上的使用情况文案 */
function usageText(state, bellId) {
  const count = schedulesUsing(state, bellId).length;
  if (count) return `${count} 条日程在用`;
  return (state.schedules || []).length ? '暂未用于日程' : '作息表还是空的';
}

/* ---------------------------------------------------------------- 铃声卡片 */

function bellCard(bell, state, ctx, isBuiltin) {
  const usedCount = schedulesUsing(state, bell.id).length;
  const auditionBtn = auditionButton(bell, state);
  const canPlay = (state.speakers || []).some((speaker) => speaker.enabled !== false);

  const playBtn = h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    title: '在全部音箱试播',
    disabled: canPlay ? null : '',
  }, icon('speaker', 15), '音箱试播');
  playBtn.addEventListener('click', () => playOnSpeakers(bell, playBtn));

  // 主入口：选择哪些日程使用这个铃声
  const applyBtn = h('button', {
    class: 'btn btn-sm btn-ghost bell-apply-btn',
    type: 'button',
    title: '选择哪些日程使用这个铃声',
    'aria-label': `把「${bell.name}」用于日程`,
  },
  icon('schedule', 15),
  h('span', { text: usedCount ? `适用于 ${usedCount} 条` : '适用于日程' }),
  icon('chevronDown', 11),
  );
  applyBtn.addEventListener('click', () => openApplyDialog(bell, ctx));

  const meta = isBuiltin
    ? [bell.desc || '内置铃声', bell.durationMs ? fmtDuration(bell.durationMs) : null].filter(Boolean).join(' · ')
    : [bell.durationMs ? fmtDuration(bell.durationMs) : '未知时长', bell.sizeBytes ? fmtBytes(bell.sizeBytes) : null, bell.uploadedAt ? `上传于 ${fmtShortDateTime(bell.uploadedAt)}` : null].filter(Boolean).join(' · ');

  return h('div', { class: `bell-card ${isBuiltin ? 'is-builtin' : ''}`.trim() },
    h('div', { class: 'bell-icon' }, icon(isBuiltin ? 'bell' : 'music', 22)),
    h('div', { class: 'bell-info' },
      h('div', { class: 'bell-name-row' },
        h('span', { class: 'bell-name', text: bell.name }),
        badge(isBuiltin ? '内置' : '自定义', isBuiltin ? 'info' : 'ok'),
      ),
      h('div', { class: 'bell-meta', text: meta }),
      h('div', { class: 'bell-usage-line' },
        usedCount
          ? h('span', { class: 'bell-usage is-on' }, icon('check', 12), `${usedCount} 条日程在用`)
          : h('span', { class: 'bell-usage', text: usageText(state, bell.id) }),
      ),
      h('div', { class: 'bell-actions' }, auditionBtn, playBtn, applyBtn),
    ),
    h('div', { class: 'bell-side-actions' }, bellMenuButton(bell, state, ctx, isBuiltin, usedCount)),
  );
}

/* ------------------------------------------------------------------ 卡片菜单 */

function menuItemNode(iconNode, label, hint, onClick, { danger = false, disabled = false } = {}) {
  const btn = h('button', {
    class: `bell-menu-item${danger ? ' is-danger' : ''}`.trim(),
    type: 'button',
    role: 'menuitem',
    disabled: disabled ? '' : null,
  },
  h('span', { class: 'bell-menu-icon' }, iconNode),
  h('span', { class: 'bell-menu-text' },
    h('span', { class: 'bell-menu-label', text: label }),
    hint ? h('span', { class: 'bell-menu-hint', text: hint }) : null,
  ),
  );
  if (!disabled && typeof onClick === 'function') {
    btn.addEventListener('click', () => {
      closePopover();
      onClick();
    });
  }
  return btn;
}

function bellMenuButton(bell, state, ctx, isBuiltin, usedCount) {
  const btn = h('button', {
    class: 'icon-btn bell-menu-btn',
    type: 'button',
    title: '更多操作',
    'aria-label': `「${bell.name}」更多操作`,
    'aria-haspopup': 'menu',
  }, icon('more', 16));

  btn.addEventListener('click', () => {
    const canPlay = (state.speakers || []).some((speaker) => speaker.enabled !== false);
    const panel = h('div', { class: 'bell-menu', role: 'menu', 'aria-label': `「${bell.name}」操作` },
      menuItemNode(icon('schedule', 16), '适用于日程…', usedCount ? `已有 ${usedCount} 条日程在用` : '选择使用这个铃声的日程', () => openApplyDialog(bell, ctx)),
      menuItemNode(icon('volume', 16), '本机试听', '在当前这台电脑上播放', async () => {
        try {
          await auditionBell(bell, { preferMp3: state.settings?.preferMp3 !== false });
        } catch (error) {
          toastError(error);
        }
      }),
      menuItemNode(icon('speaker', 16), '在音箱试播', canPlay ? '发送到全部启用的音箱' : '没有启用的音箱', () => playOnSpeakers(bell, null), { disabled: !canPlay }),
      menuItemNode(icon('edit', 16), '重命名', '只改显示名称，不改音频', () => openRenameDialog(bell, ctx)),
      isBuiltin
        ? menuItemNode(icon('lock', 16), '内置铃声不可删除', '', null, { disabled: true })
        : menuItemNode(icon('trash', 16), '删除这个铃声', '引用中的铃声无法删除', () => deleteBellFlow(bell), { danger: true }),
    );
    openPopover(btn, panel, { align: 'end', className: 'bell-menu-pop' });
  });
  return btn;
}

async function playOnSpeakers(bell, button) {
  const res = await runAction(button, () => api.play({ bellId: bell.id, targets: ['all'], name: bell.name }));
  if (!res) return;
  if (res.state) applySnapshot(res, 'mutation');
  toastResults(res.results, { successText: `试播「${bell.name}」` });
}

async function deleteBellFlow(bell) {
  const ok = await confirmDialog({
    title: '删除铃声',
    message: `确定删除「${bell.name}」吗？`,
    detail: '删除后不可恢复；若该铃声正被作息表或日历引用，将无法删除。',
    confirmText: '删除',
  });
  if (!ok) return;
  const res = await runAction(null, () => api.deleteBell(bell.id));
  if (!res) return;
  if (res.state) applySnapshot(res, 'mutation');
  toast('铃声已删除', { type: 'success' });
}

/* ------------------------------------------------------- 适用于哪些日程 */

/**
 * 「适用于…」对话框：勾选日程即可把该铃声批量应用到这些日程。
 * 已在用该铃声的日程锁定勾选，避免需要临时选择替代铃声。
 */
function openApplyDialog(bell, ctx) {
  const state = getState();
  if (!state) return;

  const schedules = (state.schedules || []).slice().sort((a, b) => {
    const ta = hmToMinutes(a.time) ?? 9999;
    const tb = hmToMinutes(b.time) ?? 9999;
    return ta - tb || String(a.name).localeCompare(String(b.name), 'zh-CN');
  });
  const usingIds = new Set(schedules.filter((schedule) => schedule.bellId === bell.id).map((schedule) => schedule.id));
  const picked = new Set(); // 本次新勾选的日程（不含已在用的）
  const filter = { keyword: '', type: 'all' };

  const summary = h('span', { class: 'muted small apply-summary' });
  const list = h('div', { class: 'apply-list', role: 'group', 'aria-label': '日程列表' });
  const noMatch = h('p', { class: 'muted small apply-empty', hidden: true, text: '没有匹配的日程' });

  const typesPresent = [...new Set(schedules.map((schedule) => schedule.type || 'custom'))]
    .filter((type) => SCHEDULE_TYPE_LABEL[type]);

  const searchInput = h('input', {
    class: 'input apply-search',
    type: 'search',
    placeholder: '搜索日程名称或时间，如 课间、09:40',
    'aria-label': '搜索日程',
    autocomplete: 'off',
    onInput: (event) => {
      filter.keyword = String(event.target.value || '').trim().toLowerCase();
      paintList();
    },
  });

  const typeChips = [h('button', {
    class: 'quick-chip is-active',
    type: 'button',
    dataset: { type: 'all' },
    onClick: (event) => pickType(event.currentTarget, 'all'),
  }, `全部 ${schedules.length}`)];
  for (const type of typesPresent) {
    const count = schedules.filter((schedule) => (schedule.type || 'custom') === type).length;
    typeChips.push(h('button', {
      class: 'quick-chip',
      type: 'button',
      dataset: { type },
      onClick: (event) => pickType(event.currentTarget, type),
    }, `${SCHEDULE_TYPE_LABEL[type]} ${count}`));
  }

  function pickType(chip, type) {
    filter.type = type;
    typeChips.forEach((node) => node.classList.toggle('is-active', node === chip));
    paintList();
  }

  function filteredSchedules() {
    return schedules.filter((schedule) => {
      if (filter.type !== 'all' && (schedule.type || 'custom') !== filter.type) return false;
      if (!filter.keyword) return true;
      const haystack = `${schedule.name} ${schedule.time} ${SCHEDULE_TYPE_LABEL[schedule.type] || ''} ${bellLabel(state, schedule.bellId)}`.toLowerCase();
      return haystack.includes(filter.keyword);
    });
  }

  function paintList() {
    list.innerHTML = '';
    const rows = filteredSchedules();
    noMatch.hidden = rows.length > 0 || !schedules.length;
    for (const schedule of rows) list.appendChild(scheduleRow(schedule));
    syncSummary();
  }

  function scheduleRow(schedule) {
    const locked = usingIds.has(schedule.id);
    const checkbox = h('input', {
      type: 'checkbox',
      class: 'checkbox',
      checked: locked || picked.has(schedule.id),
      disabled: locked ? '' : null,
      'aria-label': `${schedule.time} ${schedule.name}${locked ? '（正在使用）' : ''}`,
      onChange: (event) => {
        if (event.target.checked) picked.add(schedule.id);
        else picked.delete(schedule.id);
        event.target.closest('.apply-row')?.classList.toggle('is-picked', event.target.checked);
        syncSummary();
      },
    });
    const current = locked
      ? '正在使用这个铃声'
      : `当前：${bellLabel(state, schedule.bellId)}`;
    return h('label', { class: `apply-row${locked ? ' is-locked' : ''}${locked || picked.has(schedule.id) ? ' is-picked' : ''}`.trim() },
      h('span', { class: 'apply-check' }, checkbox),
      h('span', { class: 'apply-time', text: schedule.time || '--:--' }),
      h('span', { class: 'apply-main' },
        h('span', { class: 'apply-name', text: schedule.name }),
        h('span', { class: 'apply-sub' },
          h('span', { text: daysChipText(schedule.days) }),
          h('span', { class: 'apply-dot', text: '·' }),
          h('span', { text: SCHEDULE_TYPE_LABEL[schedule.type] || '自定义' }),
          h('span', { class: 'apply-dot', text: '·' }),
          h('span', { class: locked ? 'apply-current is-on' : 'apply-current', text: current }),
        ),
      ),
      locked ? badge('在用', 'ok') : null,
    );
  }

  function syncSummary() {
    if (picked.size) {
      summary.textContent = `将把 ${picked.size} 条日程的铃声改为「${bell.name}」`;
    } else if (usingIds.size) {
      summary.textContent = `当前已有 ${usingIds.size} 条日程在使用「${bell.name}」`;
    } else {
      summary.textContent = '勾选日程后点「应用」，就会把铃声换成这个';
    }
  }

  const selectAllBtn = h('button', {
    class: 'link-btn',
    type: 'button',
    onClick: () => {
      for (const schedule of filteredSchedules()) {
        if (!usingIds.has(schedule.id)) picked.add(schedule.id);
      }
      paintList();
    },
  }, '全选当前列表');
  const clearBtn = h('button', {
    class: 'link-btn',
    type: 'button',
    onClick: () => {
      picked.clear();
      paintList();
    },
  }, '清空选择');

  const listArea = h('div', { class: 'apply-list-wrap' }, list, noMatch);

  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const okBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '应用');

  const body = schedules.length
    ? h('div', { class: 'apply-dialog' },
      h('p', { class: 'muted small apply-tip', text: `勾选需要响起「${bell.name}」的日程，应用后它们的铃声会统一换成它。已在使用的日程会自动锁定。` }),
      h('div', { class: 'apply-toolbar' }, searchInput),      h('div', { class: 'apply-filters' }, typeChips),
      listArea,
      h('div', { class: 'apply-foot-bar' },
        h('div', { class: 'apply-bulk-links' }, selectAllBtn, h('span', { class: 'muted small', text: '·' }), clearBtn),
        h('span', { class: 'muted small', text: `共 ${schedules.length} 条日程` }),
      ),
    )
    : emptyState({
      iconName: 'schedule',
      title: '作息表还是空的',
      desc: '先去「作息表」新增日程（或用模板生成），再回来指定这个铃声用在哪几条上。',
      actionLabel: '去作息表',
      onAction: () => {
        modal.close();
        location.hash = '#/schedules';
      },
    });

  const modal = openModal({
    title: `适用于「${bell.name}」`,
    subtitle: '选择哪些日程使用这个铃声',
    content: body,
    footer: h('div', { class: 'modal-actions apply-actions' },
      summary,
      h('span', { class: 'toolbar-spacer' }),
      cancelBtn,
      okBtn,
    ),
    size: 'md',
  });
  cancelBtn.addEventListener('click', () => modal.close());

  okBtn.addEventListener('click', async () => {
    const ids = [...picked];
    if (!ids.length) {
      toast('请先勾选要使用这个铃声的日程', { type: 'warn' });
      return;
    }
    setBusy(okBtn, true);
    try {
      const res = await api.bulkSchedules({ action: 'bell', ids, bellId: bell.id });
      if (res && res.state) applySnapshot(res, 'mutation');
      toast(`已把「${bell.name}」用于 ${res?.affected ?? ids.length} 条日程`, { type: 'success' });
      modal.close();
      if (typeof ctx?.rerender === 'function') ctx.rerender();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(okBtn, false);
    }
  });

  paintList();
}

function auditionButton(bell, state) {
  const playing = isAuditionPlaying() && currentAuditionBellId() === bell.id;
  const btn = h('button', {
    class: `btn btn-sm ${playing ? 'btn-warn' : 'btn-ghost'}`,
    type: 'button',
    dataset: { auditionBell: bell.id },
  }, icon(playing ? 'stop' : 'volume', 15), h('span', { text: playing ? '停止试听' : '本机试听' }));
  btn.addEventListener('click', async () => {
    try {
      await auditionBell(bell, { preferMp3: state.settings?.preferMp3 !== false });
    } catch (error) {
      toastError(error);
    }
  });
  return btn;
}

function openRenameDialog(bell, ctx) {
  const input = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '40',
    value: bell.name,
    required: true,
  });
  const content = h('div', { class: 'form-grid' },
    formRow({ label: '铃声名称', control: input, required: true, hint: bell.kind === 'builtin' ? '内置铃声仅支持改名，不影响音频文件' : '' }),
  );
  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '保存');
  const modal = openModal({ title: '重命名铃声', content, footer: h('div', { class: 'modal-actions' }, cancelBtn, saveBtn), size: 'sm' });
  cancelBtn.addEventListener('click', () => modal.close());
  const save = async () => {
    const name = input.value.trim();
    if (!name) {
      toast('名称不能为空', { type: 'warn' });
      input.focus();
      return;
    }
    setBusy(saveBtn, true);
    try {
      const res = await api.renameBell(bell.id, name);
      if (res && res.state) applySnapshot(res, 'mutation');
      toast('名称已更新', { type: 'success' });
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  };
  saveBtn.addEventListener('click', save);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      save();
    }
  });
}
