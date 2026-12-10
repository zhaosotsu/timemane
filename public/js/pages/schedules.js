/**
 * 作息表页
 * 列表 / 新增 / 编辑 / 删除 / 单条启停 / 批量启停删除 / 整体平移 / 模板生成
 */

import {
  h,
  daysChipText,
  hmToMinutes,
  fmtDuration,
  WEEKDAY_CN,
} from '../util.js';
import { icon } from '../icons.js';
import { api } from '../api.js';
import { getState, applySnapshot, store } from '../store.js';
import {
  bellLabel,
  findBell,
  findSpeaker,
  targetLabels,
  SCHEDULE_TYPE_LABEL,
} from '../model.js';
import {
  badge,
  card,
  confirmDialog,
  emptyState,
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
import { auditionBell, isAuditionPlaying, currentAuditionBellId } from '../audio.js';

export const id = 'schedules';
export const title = '作息表';

/** 当前批量选择（模块级，跨快照刷新保留） */
const selection = new Set();
let lastPlayedBellId = null;

export function render(view, ctx) {
  const state = getState();
  view.innerHTML = '';
  if (!state) return;

  const schedules = (state.schedules || []).slice().sort((a, b) => {
    const ta = hmToMinutes(a.time) ?? 9999;
    const tb = hmToMinutes(b.time) ?? 9999;
    return ta - tb || String(a.name).localeCompare(String(b.name), 'zh-CN');
  });

  // 清理已删除条目的选择
  for (const selectedId of [...selection]) {
    if (!schedules.some((s) => s.id === selectedId)) selection.delete(selectedId);
  }

  view.append(
    pageHead({
      title: '作息表',
      desc: '按星期与调休日历自动打铃；支持批量启停、整体平移与模板生成',
      actions: [
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => openTemplateDialog(ctx) }, icon('template', 16), '从模板生成'),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openEditor(null, ctx) }, icon('plus', 16), '新增日程'),
      ],
    }),
    card({
      className: 'schedules-card',
      children: [
        bulkToolbar(schedules, ctx),
        schedules.length ? list(schedules, state, ctx) : emptyState({
          iconName: 'schedule',
          title: '作息表还是空的',
          desc: '可以手动新增日程，或使用小学/初中/高中模板一键生成。',
          actionLabel: '从模板生成',
          onAction: () => openTemplateDialog(ctx),
        }),
      ],
    }),
  );
}

/* -------------------------------------------------------------- 批量工具栏 */

function bulkToolbar(schedules, ctx) {
  const allChecked = schedules.length > 0 && selection.size === schedules.length;
  const selectAll = h('input', {
    type: 'checkbox',
    class: 'checkbox',
    checked: allChecked,
    'aria-label': '全选日程',
    onChange: (event) => {
      if (event.target.checked) schedules.forEach((s) => selection.add(s.id));
      else selection.clear();
      ctx.rerender();
    },
  });
  const plural = selection.size === 1 ? '项' : '项';

  const btnEnable = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('check', 15), '启用');
  btnEnable.addEventListener('click', () => bulk(ctx, 'enable', btnEnable));
  const btnDisable = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('mute', 15), '停用');
  btnDisable.addEventListener('click', () => bulk(ctx, 'disable', btnDisable));
  const btnShift = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('shift', 15), '整体平移');
  btnShift.addEventListener('click', () => openShiftDialog(ctx));
  const btnDelete = h('button', { class: 'btn btn-danger btn-sm', type: 'button' }, icon('trash', 15), '删除');
  btnDelete.addEventListener('click', async () => {
    if (!selection.size) return;
    const ok = await confirmDialog({
      title: '批量删除日程',
      message: `确定删除选中的 ${selection.size} 条日程吗？`,
      confirmText: `删除 ${selection.size} 条`,
      danger: true,
    });
    if (!ok) return;
    const res = await runAction(btnDelete, () => api.bulkSchedules({ action: 'delete', ids: [...selection] }));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    selection.clear();
    toast(`已删除日程`, { type: 'success' });
  });

  return h('div', { class: 'bulk-toolbar' },
    h('label', { class: 'select-all' }, selectAll, h('span', { text: selection.size ? `已选 ${selection.size} ${plural}` : '全选' })),
    selection.size
      ? h('div', { class: 'bulk-actions' }, btnEnable, btnDisable, btnShift,
        h('button', {
          class: 'btn btn-ghost btn-sm',
          type: 'button',
          onClick: () => { selection.clear(); ctx.rerender(); },
        }, '取消选择'),
        btnDelete)
      : h('span', { class: 'muted small', text: '勾选日程后可批量操作' }),
    h('span', { class: 'toolbar-spacer' }),
    h('span', { class: 'muted small', text: `共 ${schedules.length} 条` }),
  );
}

async function bulk(ctx, action, button) {
  if (!selection.size) return;
  const res = await runAction(button, () => api.bulkSchedules({ action, ids: [...selection] }));
  if (!res) return;
  if (res.state) applySnapshot(res, 'mutation');
  toast(action === 'enable' ? '已启用选中日程' : '已停用选中日程', { type: 'success' });
}

/* -------------------------------------------------------------------- 列表 */

function list(schedules, state, ctx) {
  const nodes = schedules.map((schedule) => row(schedule, state, ctx));
  return h('div', { class: 'schedule-list' }, nodes);
}

function row(schedule, state, ctx) {
  const checked = selection.has(schedule.id);
  const checkbox = h('input', {
    type: 'checkbox',
    class: 'checkbox',
    checked,
    'aria-label': `选择 ${schedule.name}`,
    onChange: (event) => {
      if (event.target.checked) selection.add(schedule.id);
      else selection.delete(schedule.id);
      ctx.rerender();
    },
  });

  const enableSwitch = switchField({
    label: '',
    checked: schedule.enabled !== false,
    onChange: async (event) => {
      const checkedValue = event.target.checked;
      event.target.disabled = true;
      const res = await runAction(null, () => api.updateSchedule(schedule.id, { enabled: checkedValue }));
      if (!res) {
        event.target.checked = !checkedValue;
        event.target.disabled = false;
        return;
      }
      if (res.state) applySnapshot(res, 'mutation');
      toast(checkedValue ? `已启用「${schedule.name}」` : `已停用「${schedule.name}」`, { type: 'success' });
    },
  });
  enableSwitch.classList.add('sched-switch');

  const editBtn = h('button', { class: 'icon-btn', type: 'button', title: '编辑', 'aria-label': '编辑' }, icon('edit', 16));
  editBtn.addEventListener('click', () => openEditor(schedule, ctx));

  const playBtn = h('button', { class: 'icon-btn', type: 'button', title: '立即播放', 'aria-label': '立即播放' }, icon('play', 16));
  playBtn.addEventListener('click', async () => {
    if (!schedule.bellId) {
      toast('该日程未关联铃声', { type: 'warn' });
      return;
    }
    const res = await runAction(playBtn, () => api.play({
      bellId: schedule.bellId,
      targets: schedule.targets && schedule.targets.length ? schedule.targets : ['all'],
      ...(schedule.volume !== null && schedule.volume !== undefined ? { volume: schedule.volume } : {}),
      name: schedule.name,
    }));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toastResults(res.results, { successText: `播放「${schedule.name}」` });
  });

  const deleteBtn = h('button', { class: 'icon-btn danger', type: 'button', title: '删除', 'aria-label': '删除' }, icon('trash', 16));
  deleteBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '删除日程',
      message: `确定删除「${schedule.name}」（${schedule.time}）吗？`,
      detail: '删除后该时间点将不再自动打铃。',
      confirmText: '删除',
    });
    if (!ok) return;
    const res = await runAction(deleteBtn, () => api.deleteSchedule(schedule.id));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    selection.delete(schedule.id);
    toast('日程已删除', { type: 'success' });
  });

  const typeLabel = SCHEDULE_TYPE_LABEL[schedule.type] || '自定义';

  return h('div', { class: `schedule-row ${schedule.enabled === false ? 'is-disabled' : ''} ${checked ? 'is-selected' : ''}`.trim() },
    h('div', { class: 'sched-check' }, checkbox),
    h('div', { class: 'sched-time' }, h('span', { class: 'time-main', text: schedule.time || '--:--' }), h('span', { class: `type-tag type-${schedule.type || 'custom'}`, text: typeLabel })),
    h('div', { class: 'sched-main' },
      h('div', { class: 'sched-title-row' },
        h('span', { class: 'sched-name', text: schedule.name }),
        schedule.remark ? h('span', { class: 'sched-remark', text: schedule.remark }) : null,
      ),
      h('div', { class: 'sched-meta' },
        h('span', { class: 'meta-item' }, icon('calendar', 13), daysChipText(schedule.days)),
        h('span', { class: 'meta-item' }, icon('bell', 13), bellLabel(state, schedule.bellId)),
        h('span', { class: 'meta-item' }, icon('speaker', 13), targetLabels(state, schedule.targets).join('、')),
        h('span', { class: 'meta-item' }, icon('volume', 13), schedule.volume === null || schedule.volume === undefined ? '默认音量' : `音量 ${schedule.volume}%`),
      ),
    ),
    h('div', { class: 'sched-actions' }, enableSwitch, playBtn, editBtn, deleteBtn),
  );
}

/* ------------------------------------------------------------------ 编辑器 */

function openEditor(schedule, ctx) {
  const state = getState();
  if (!state) return;
  const isEdit = Boolean(schedule && schedule.id);
  const model = isEdit ? { ...schedule } : {
    name: '',
    time: '08:00',
    days: [1, 2, 3, 4, 5],
    bellId: (state.bells || [])[0]?.id || '',
    type: 'class',
    enabled: true,
    targets: ['all'],
    volume: null,
    remark: '',
  };
  if (!Array.isArray(model.days)) model.days = [];
  if (!Array.isArray(model.targets) || !model.targets.length) model.targets = ['all'];

  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '40',
    placeholder: '例如：第一节课、课间操、放学铃',
    value: model.name,
    required: true,
    autocomplete: 'off',
  });

  const timeInput = h('input', {
    class: 'input',
    type: 'time',
    value: model.time || '08:00',
    required: true,
  });

  // 星期多选
  const dayPicker = h('div', { class: 'day-picker', role: 'group', 'aria-label': '选择星期' },
    WEEKDAY_CN.map((label, idx) => {
      const day = idx + 1;
      const btn = h('button', {
        type: 'button',
        class: `day-chip ${model.days.includes(day) ? 'is-active' : ''}`,
        'aria-pressed': model.days.includes(day) ? 'true' : 'false',
        onClick: (event) => {
          const el = event.currentTarget;
          const active = el.classList.toggle('is-active');
          el.setAttribute('aria-pressed', active ? 'true' : 'false');
          if (!dayPicker.querySelector('.day-chip.is-active')) {
            // 全部取消时恢复为“每天”（空数组语义 = 每天）
            el.classList.add('is-active');
            el.setAttribute('aria-pressed', 'true');
          }
        },
      }, label);
      return btn;
    }),
  );
  const quickDays = h('div', { class: 'day-quick' },
    h('button', { type: 'button', class: 'link-btn', onClick: () => setDays(dayPicker, [1, 2, 3, 4, 5]) }, '周一至周五'),
    h('button', { type: 'button', class: 'link-btn', onClick: () => setDays(dayPicker, [1, 2, 3, 4, 5, 6, 7]) }, '每天'),
    h('button', { type: 'button', class: 'link-btn', onClick: () => setDays(dayPicker, [6, 7]) }, '周末'),
  );

  const bellSelect = selectControl(
    (state.bells || []).map((bell) => ({ value: bell.id, label: bell.name })),
    model.bellId,
    {},
  );

  const auditionBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('volume', 15), '试听');
  const syncAuditionBtn = () => {
    const playing = isAuditionPlaying() && currentAuditionBellId() === bellSelect.value;
    auditionBtn.innerHTML = '';
    auditionBtn.append(icon(playing ? 'stop' : 'volume', 15), document.createTextNode(playing ? '停止试听' : '试听'));
  };
  document.addEventListener('tm-audio', syncAuditionBtn);
  auditionBtn.addEventListener('click', async () => {
    const bell = findBell(state, bellSelect.value);
    if (!bell) return;
    try {
      await auditionBell(bell, { preferMp3: state.settings?.preferMp3 !== false });
      syncAuditionBtn();
    } catch (error) {
      toastError(error);
    }
  });

  const typeSelect = selectControl(
    Object.entries(SCHEDULE_TYPE_LABEL).map(([value, label]) => ({ value, label })),
    model.type || 'class',
    {},
  );

  // 播放目标
  const targetPicker = h('div', { class: 'target-picker', role: 'group', 'aria-label': '选择播放目标' });
  const allToggle = h('label', { class: 'target-item' },
    h('input', { type: 'checkbox', class: 'checkbox', value: 'all', checked: model.targets.includes('all') ? '' : null }),
    h('span', { text: '全部音箱' }),
  );
  targetPicker.appendChild(allToggle);
  (state.speakers || []).forEach((speaker) => {
    targetPicker.appendChild(h('label', { class: 'target-item' },
      h('input', { type: 'checkbox', class: 'checkbox', value: speaker.id, checked: model.targets.includes(speaker.id) ? '' : null, disabled: speaker.enabled === false ? '' : null }),
      h('span', { text: speaker.name }),
      speaker.enabled === false ? h('span', { class: 'muted small', text: '（已停用）' }) : null,
    ));
  });
  targetPicker.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return;
    if (target.value === 'all' && target.checked) {
      targetPicker.querySelectorAll('input[type="checkbox"]').forEach((input) => {
        if (input.value !== 'all') input.checked = false;
      });
    } else if (target.value !== 'all' && target.checked) {
      const all = targetPicker.querySelector('input[value="all"]');
      if (all) all.checked = false;
    }
  });

  const volumeInput = h('input', {
    class: 'input',
    type: 'number',
    min: '0',
    max: '100',
    step: '1',
    placeholder: '留空 = 默认音量',
    value: model.volume === null || model.volume === undefined ? '' : String(model.volume),
  });

  const remarkInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '80',
    placeholder: '可选，例如：周一升旗',
    value: model.remark || '',
  });

  const enabledSwitch = switchField({
    label: '启用该日程',
    checked: model.enabled !== false,
  });

  const form = h('form', { class: 'form-grid', id: 'schedule-form', autocomplete: 'off' },
    formRow({ label: '日程名称', control: nameInput, required: true }),
    h('div', { class: 'form-grid-2' },
      formRow({ label: '打铃时间', control: timeInput, required: true }),
      formRow({ label: '条目类型', control: typeSelect }),
    ),
    formRow({ label: '执行星期', control: h('div', {}, dayPicker, quickDays), hint: '默认周一至周五；周末需在「日历」中设为调休上班才会执行' }),
    formRow({
      label: '铃声',
      control: h('div', { class: 'inline-field' }, bellSelect, auditionBtn),
      required: true,
    }),
    formRow({ label: '播放目标', control: targetPicker, hint: '选择「全部音箱」时，后续新增的音箱也会自动包含' }),
    h('div', { class: 'form-grid-2' },
      formRow({ label: '音量覆盖', control: volumeInput, hint: '0–100，留空使用全局默认音量' }),
      formRow({ label: '备注', control: remarkInput }),
    ),
    enabledSwitch,
  );

  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), isEdit ? '保存修改' : '创建日程');
  const footer = h('div', { class: 'modal-actions' }, cancelBtn, saveBtn);

  const modal = openModal({
    title: isEdit ? '编辑日程' : '新增日程',
    subtitle: '时间按服务器本地时区执行',
    content: form,
    footer,
    size: 'md',
    onClose: () => document.removeEventListener('tm-audio', syncAuditionBtn),
  });
  cancelBtn.addEventListener('click', () => modal.close());

  function collect() {
    const days = [...dayPicker.querySelectorAll('.day-chip.is-active')]
      .map((btn) => WEEKDAY_CN.indexOf(btn.textContent) + 1)
      .filter((d) => d >= 1 && d <= 7)
      .sort((a, b) => a - b);
    const targetInputs = [...targetPicker.querySelectorAll('input[type="checkbox"]:checked')];
    let targets = targetInputs.map((input) => input.value);
    if (targets.includes('all') || targets.length === 0) targets = ['all'];
    const volumeRaw = volumeInput.value.trim();
    const volume = volumeRaw === '' ? null : Number(volumeRaw);
    return {
      name: nameInput.value.trim(),
      time: timeInput.value,
      days,
      bellId: bellSelect.value,
      type: typeSelect.value,
      enabled: enabledSwitch.querySelector('input').checked,
      targets,
      volume: Number.isFinite(volume) ? Math.max(0, Math.min(100, Math.round(volume))) : null,
      remark: remarkInput.value.trim(),
    };
  }

  async function save() {
    const payload = collect();
    if (!payload.name) {
      toast('请填写日程名称', { type: 'warn' });
      nameInput.focus();
      return;
    }
    if (!payload.time) {
      toast('请选择打铃时间', { type: 'warn' });
      timeInput.focus();
      return;
    }
    if (!payload.bellId) {
      toast('请先选择铃声（可在铃声库上传）', { type: 'warn' });
      return;
    }
    setBusy(saveBtn, true);
    try {
      const res = isEdit
        ? await api.updateSchedule(schedule.id, payload)
        : await api.createSchedule(payload);
      if (res && res.state) applySnapshot(res, 'mutation');
      toast(isEdit ? '日程已保存' : '日程已创建', { type: 'success' });
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  }

  saveBtn.addEventListener('click', save);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    save();
  });
}

function setDays(dayPicker, days) {
  dayPicker.querySelectorAll('.day-chip').forEach((btn, index) => {
    const active = days.includes(index + 1);
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

/* -------------------------------------------------------------- 模板与平移 */

function openTemplateDialog(ctx) {
  const options = [
    { value: 'primary', label: '小学模板', desc: '早读、七节课、大课间、午休与放学，共 18 个时间点' },
    { value: 'middle', label: '初中模板', desc: '早起、早读、课间操、午休与放学，共 22 个时间点' },
    { value: 'high', label: '高中模板', desc: '早读、七节课、三节晚自习与熄灯，共 29 个时间点' },
  ];
  const selected = { value: 'primary' };
  const list = h('div', { class: 'template-list' }, options.map((option) => {
    const btn = h('button', {
      type: 'button',
      class: `template-item ${option.value === selected.value ? 'is-active' : ''}`,
      onClick: () => {
        selected.value = option.value;
        list.querySelectorAll('.template-item').forEach((el) => el.classList.toggle('is-active', el === btn));
      },
    },
    h('span', { class: 'template-name', text: option.label }),
    h('span', { class: 'template-desc', text: option.desc }),
    );
    return btn;
  }));

  const replaceSwitch = switchField({
    label: '替换现有日程',
    desc: '开启后会先清空当前作息表，再生成模板（危险）',
    checked: false,
  });

  const content = h('div', { class: 'template-dialog' },
    h('p', { class: 'muted small', text: '模板会基于内置铃声自动生成常规作息，生成后可逐条微调时间。' }),
    list,
    replaceSwitch,
  );

  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const okBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('template', 16), '生成模板');
  const modal = openModal({ title: '从模板生成作息表', content, footer: h('div', { class: 'modal-actions' }, cancelBtn, okBtn), size: 'md' });
  cancelBtn.addEventListener('click', () => modal.close());

  okBtn.addEventListener('click', async () => {
    const replace = replaceSwitch.querySelector('input').checked;
    if (replace) {
      const ok = await confirmDialog({
        title: '确认替换作息表',
        message: '模板生成将删除当前全部日程，确定继续吗？',
        confirmText: '清空并生成',
      });
      if (!ok) return;
    }
    const res = await runAction(okBtn, () => api.templateSchedules(selected.value, replace));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    const created = typeof res.created === 'number' ? res.created : (Array.isArray(res.created) ? res.created.length : null);
    toast(created ? `已生成 ${created} 条日程` : '模板已生成', { type: 'success' });
    modal.close();
  });
}

function openShiftDialog(ctx) {
  if (!selection.size) {
    toast('请先勾选需要平移的日程', { type: 'warn' });
    return;
  }
  const minutesInput = h('input', {
    class: 'input',
    type: 'number',
    value: '5',
    step: '1',
    min: '-600',
    max: '600',
  });
  const content = h('div', { class: 'form-grid' },
    h('p', { class: 'muted', text: `将对选中的 ${selection.size} 条日程整体平移时间（越界的时间点会被丢弃并提示）。` }),
    formRow({
      label: '平移分钟数',
      control: minutesInput,
      hint: '正数 = 延后，负数 = 提前。例如 5 表示全部推迟 5 分钟。',
      required: true,
    }),
  );
  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const okBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('shift', 16), '应用平移');
  const modal = openModal({ title: '整体平移时间', content, footer: h('div', { class: 'modal-actions' }, cancelBtn, okBtn), size: 'sm' });
  cancelBtn.addEventListener('click', () => modal.close());
  okBtn.addEventListener('click', async () => {
    const minutes = Number(minutesInput.value);
    if (!Number.isFinite(minutes) || minutes === 0) {
      toast('请输入非 0 的平移分钟数', { type: 'warn' });
      return;
    }
    const res = await runAction(okBtn, () => api.bulkSchedules({ action: 'shift', ids: [...selection], minutes }));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    const affected = res.affected;
    const count = Array.isArray(affected) ? affected.length : (typeof affected === 'number' ? affected : selection.size);
    toast(`已平移 ${count} 条日程（${minutes > 0 ? '+' : ''}${minutes} 分钟）`, { type: 'success' });
    selection.clear();
    modal.close();
  });
}
