/**
 * 铃声库页
 * 内置铃声试听/音箱试播；上传自定义音频（进度）；改名、删除
 */

import { h, fmtDuration, fmtBytes, fmtShortDateTime } from '../util.js';
import { icon } from '../icons.js';
import { api, uploadBell } from '../api.js';
import { getState, applySnapshot, store } from '../store.js';
import { bellAudioUrl, findBell } from '../model.js';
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
      desc: `内置铃声 ${builtinBells.length} 个 · 自定义音频 ${uploadBells.length} 个`,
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
      desc: '随程序提供，可改名与试听，不可删除',
      iconName: 'bell',
      className: 'bells-card',
      children: builtinBells.length
        ? [h('div', { class: 'bell-grid' }, builtinBells.map((bell) => bellCard(bell, state, ctx, true)))]
        : [emptyState({ iconName: 'bell', title: '没有内置铃声', desc: '内置音频文件可能未随程序部署，请联系管理员检查 assets/bells。', compact: true })],
    }),
    card({
      title: '自定义铃声',
      desc: '上传的音频，可随时改名或删除',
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

/* ---------------------------------------------------------------- 铃声卡片 */

function bellCard(bell, state, ctx, isBuiltin) {
  const auditionBtn = auditionButton(bell, state);
  const canPlay = (state.speakers || []).some((speaker) => speaker.enabled !== false);

  const playBtn = h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    title: '在全部音箱试播',
    disabled: canPlay ? null : '',
  }, icon('speaker', 15), '音箱试播');
  playBtn.addEventListener('click', async () => {
    const res = await runAction(playBtn, () => api.play({ bellId: bell.id, targets: ['all'], name: bell.name }));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toastResults(res.results, { successText: `试播「${bell.name}」` });
  });

  const renameBtn = h('button', { class: 'icon-btn', type: 'button', title: '重命名', 'aria-label': '重命名' }, icon('edit', 16));
  renameBtn.addEventListener('click', () => openRenameDialog(bell, ctx));

  const deleteBtn = h('button', {
    class: 'icon-btn danger',
    type: 'button',
    title: isBuiltin ? '内置铃声不可删除' : '删除',
    'aria-label': '删除',
    disabled: isBuiltin ? '' : null,
  }, icon('trash', 16));
  if (!isBuiltin) {
    deleteBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: '删除铃声',
        message: `确定删除「${bell.name}」吗？`,
        detail: '删除后不可恢复；若该铃声正被作息表引用，将无法删除。',
        confirmText: '删除',
      });
      if (!ok) return;
      const res = await runAction(deleteBtn, () => api.deleteBell(bell.id));
      if (!res) return;
      if (res.state) applySnapshot(res, 'mutation');
      toast('铃声已删除', { type: 'success' });
    });
  }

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
      h('div', { class: 'bell-actions' }, auditionBtn, playBtn),
    ),
    h('div', { class: 'bell-side-actions' }, renameBtn, deleteBtn),
  );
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
