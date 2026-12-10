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
  openPopover,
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

/* ------------------------------------------------------- 音量 / 时间小工具 */

function globalVolume(state) {
  const value = Number(state?.settings?.defaultVolume);
  return Number.isFinite(value) ? value : 60;
}

/** 日程自身音量；null 表示跟随全局 */
function ownVolume(schedule) {
  return schedule.volume === null || schedule.volume === undefined ? null : schedule.volume;
}

/** 日程实际生效音量 */
function effectiveVolume(state, schedule) {
  const own = ownVolume(schedule);
  return own === null ? globalVolume(state) : own;
}

function volumeText(state, schedule) {
  const own = ownVolume(schedule);
  return own === null ? `默认 ${globalVolume(state)}%` : `${own}%`;
}

/** HH:MM 加减分钟，结果限制在 00:00–23:59 */
function shiftTimeHM(time, delta) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time || ''));
  if (!match) return null;
  const base = Number(match[1]) * 60 + Number(match[2]);
  const next = Math.max(0, Math.min(23 * 60 + 59, base + delta));
  return `${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`;
}

function bellMetaText(bell) {
  if (!bell) return '未选择';
  if (bell.kind === 'builtin') return bell.desc || '内置铃声';
  return bell.durationMs ? fmtDuration(bell.durationMs) : '自定义音频';
}

/**
 * 铃声选择列表（带试听），用于快速换铃声与批量换铃声
 * @returns {{el:HTMLElement, getValue:Function, setValue:Function}}
 */
function createBellPicker({ state, selectedId = '', auditionVolume = null, onPick = null } = {}) {
  const list = h('div', { class: 'bell-pick-list' });
  let current = selectedId;

  function paint() {
    list.innerHTML = '';
    const bells = state.bells || [];
    if (!bells.length) {
      list.appendChild(h('p', { class: 'muted small', text: '铃声库还是空的，请先到「铃声库」上传音频。' }));
      return;
    }
    for (const bell of bells) {
      const active = bell.id === current;
      const auditionBtn = h('button', {
        class: 'icon-btn bell-pick-audition',
        type: 'button',
        title: `试听「${bell.name}」`,
        'aria-label': `试听「${bell.name}」`,
      }, icon('volume', 15));
      auditionBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        event.preventDefault();
        try {
          await auditionBell(bell, {
            preferMp3: state.settings?.preferMp3 !== false,
            volume: auditionVolume,
          });
        } catch (error) {
          toastError(error);
        }
      });
      const item = h('button', {
        class: `bell-pick-item${active ? ' is-active' : ''}`.trim(),
        type: 'button',
        title: bell.name,
        'aria-pressed': active ? 'true' : 'false',
        onClick: () => {
          current = bell.id;
          paint();
          if (typeof onPick === 'function') onPick(bell);
        },
      },
      h('span', { class: 'bell-pick-main' },
        h('span', { class: 'bell-pick-name', text: bell.name }),
        h('span', { class: 'bell-pick-meta', text: bellMetaText(bell) }),
      ),
      h('span', { class: 'bell-pick-side' },
        auditionBtn,
        active ? h('span', { class: 'bell-pick-check' }, icon('check', 15)) : h('span', { class: 'bell-pick-check' }),
      ),
      );
      list.appendChild(item);
    }
  }

  paint();
  return {
    el: list,
    getValue: () => current,
    setValue: (value) => { current = value; paint(); },
  };
}

/* ---------------------------------------------------------- 快速编辑浮层 */

/** 快速调整时间 */
function openTimeQuick(anchor, schedule) {
  const current = schedule.time || '08:00';
  const input = h('input', {
    class: 'input time-quick-input',
    type: 'time',
    value: current,
    'aria-label': `「${schedule.name}」打铃时间`,
  });
  const chips = [-10, -5, -1, 1, 5, 10].map((delta) => h('button', {
    class: 'quick-chip',
    type: 'button',
    onClick: () => {
      const next = shiftTimeHM(input.value || current, delta);
      if (next) input.value = next;
    },
  }, delta > 0 ? `+${delta}` : String(delta)));
  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '保存');
  const panel = h('div', { class: 'quick-panel' },
    h('div', { class: 'quick-panel-head' },
      h('span', { class: 'quick-panel-title' }, icon('clock', 15), h('span', { text: '调整时间' })),
      h('span', { class: 'muted small ellipsis', text: schedule.name }),
    ),
    input,
    h('div', { class: 'quick-chips' }, chips),
    h('div', { class: 'quick-panel-foot' },
      h('span', { class: 'muted small', text: `原时间 ${current}，快捷按钮按分钟加减` }),
      saveBtn,
    ),
  );
  const pop = openPopover(anchor, panel, { align: 'start', className: 'quick-pop' });
  const save = async () => {
    const time = input.value;
    if (!/^\d{2}:\d{2}$/.test(time)) {
      toast('请选择有效的时间', { type: 'warn' });
      return;
    }
    if (time === schedule.time) {
      pop?.close();
      return;
    }
    setBusy(saveBtn, true);
    try {
      const res = await api.updateSchedule(schedule.id, { time });
      pop?.close();
      if (res && res.state) applySnapshot(res, 'mutation');
      toast(`「${schedule.name}」时间已改为 ${time}`, { type: 'success' });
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
  setTimeout(() => input.focus({ preventScroll: true }), 40);
}

/** 快速更换铃声 */
function openBellQuick(anchor, schedule) {
  const state = getState();
  if (!state) return;
  let pop = null;
  const picker = createBellPicker({
    state,
    selectedId: schedule.bellId,
    auditionVolume: effectiveVolume(state, schedule),
    onPick: async (bell) => {
      if (bell.id === schedule.bellId) {
        pop?.close();
        return;
      }
      try {
        const res = await api.updateSchedule(schedule.id, { bellId: bell.id });
        pop?.close();
        if (res && res.state) applySnapshot(res, 'mutation');
        toast(`「${schedule.name}」铃声已改为「${bell.name}」`, { type: 'success' });
      } catch (error) {
        toastError(error);
        picker.setValue(schedule.bellId);
      }
    },
  });
  const panel = h('div', { class: 'quick-panel bell-quick-panel' },
    h('div', { class: 'quick-panel-head' },
      h('span', { class: 'quick-panel-title' }, icon('bell', 15), h('span', { text: '更换铃声' })),
      h('span', { class: 'muted small ellipsis', text: schedule.name }),
    ),
    picker.el,
    h('div', { class: 'quick-panel-foot' },
      h('span', { class: 'muted small', text: `试听按该日程音量（${effectiveVolume(state, schedule)}%）播放` }),
      h('button', {
        class: 'link-btn',
        type: 'button',
        onClick: () => { pop?.close(); location.hash = '#/bells'; },
      }, '管理铃声库'),
    ),
  );
  pop = openPopover(anchor, panel, { align: 'start', className: 'quick-pop bell-quick' });
}

/** 快速调整该日程音量 */
function openVolumeQuick(anchor, schedule) {
  const state = getState();
  if (!state) return;
  const global = globalVolume(state);
  const own = ownVolume(schedule);
  let follow = own === null;
  const label = h('span', { class: 'range-value', text: follow ? `跟随全局 ${global}%` : `${own}%` });
  const slider = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(follow ? global : own),
    'aria-label': `「${schedule.name}」音量`,
    onInput: (event) => {
      follow = false;
      label.textContent = `${event.target.value}%`;
    },
  });
  const chips = [0, 30, 60, 80, 100].map((value) => h('button', {
    class: 'quick-chip',
    type: 'button',
    onClick: () => {
      follow = false;
      slider.value = String(value);
      label.textContent = `${value}%`;
    },
  }, value === 0 ? '静音' : `${value}%`));
  const followBtn = h('button', {
    class: `quick-chip${follow ? ' is-active' : ''}`.trim(),
    type: 'button',
    onClick: () => {
      follow = true;
      slider.value = String(global);
      label.textContent = `跟随全局 ${global}%`;
    },
  }, '跟随全局');
  const auditionBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('volume', 15), '按此音量试听');
  const currentVolume = () => (follow ? global : Number(slider.value));
  auditionBtn.addEventListener('click', async () => {
    const bell = findBell(state, schedule.bellId);
    if (!bell) {
      toast('该日程还没有关联铃声', { type: 'warn' });
      return;
    }
    try {
      await auditionBell(bell, { preferMp3: state.settings?.preferMp3 !== false, volume: currentVolume() });
    } catch (error) {
      toastError(error);
    }
  });
  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '保存');
  const panel = h('div', { class: 'quick-panel' },
    h('div', { class: 'quick-panel-head' },
      h('span', { class: 'quick-panel-title' }, icon('volume', 15), h('span', { text: '调整音量' })),
      h('span', { class: 'muted small ellipsis', text: schedule.name }),
    ),
    h('div', { class: 'volume-control' }, slider, label),
    h('div', { class: 'quick-chips' }, followBtn, chips),
    h('p', { class: 'quick-hint muted small', text: `全局默认音量 ${global}%。日程单独设置的音量优先于全局。` }),
    h('div', { class: 'quick-panel-foot' }, auditionBtn, saveBtn),
  );
  const pop = openPopover(anchor, panel, { align: 'start', className: 'quick-pop' });
  saveBtn.addEventListener('click', async () => {
    const volume = follow ? null : Number(slider.value);
    setBusy(saveBtn, true);
    try {
      const res = await api.updateSchedule(schedule.id, { volume });
      pop?.close();
      if (res && res.state) applySnapshot(res, 'mutation');
      toast(volume === null ? `「${schedule.name}」音量已恢复跟随全局` : `「${schedule.name}」音量已设为 ${volume}%`, { type: 'success' });
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  });
}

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
      desc: '按星期与调休日历自动打铃；支持行内快速调整、批量换铃/设音量、整体平移与模板生成',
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
  const btnBell = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('bell', 15), '换铃声');
  btnBell.addEventListener('click', () => openBulkBellDialog(ctx));
  const btnVolume = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('volume', 15), '设音量');
  btnVolume.addEventListener('click', () => openBulkVolumeDialog(ctx));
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
      ? h('div', { class: 'bulk-actions' }, btnEnable, btnDisable, btnBell, btnVolume, btnShift,
        h('button', {
          class: 'btn btn-ghost btn-sm',
          type: 'button',
          onClick: () => { selection.clear(); ctx.rerender(); },
        }, '取消选择'),
        btnDelete)
      : h('span', { class: 'muted small', text: '勾选日程后可批量启停、换铃声、设音量或平移时间' }),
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

  const auditionBtn = h('button', {
    class: 'icon-btn sched-audition',
    type: 'button',
    title: '本机试听（按该日程音量）',
    'aria-label': '本机试听',
  }, icon('volume', 16));
  auditionBtn.addEventListener('click', async () => {
    const bell = findBell(state, schedule.bellId);
    if (!bell) {
      toast('该日程未关联铃声', { type: 'warn' });
      return;
    }
    try {
      await auditionBell(bell, {
        preferMp3: state.settings?.preferMp3 !== false,
        volume: effectiveVolume(state, schedule),
      });
    } catch (error) {
      toastError(error);
    }
  });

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
  const timeBtn = h('button', {
    class: 'time-btn',
    type: 'button',
    title: '点击快速调整时间',
    'aria-label': `「${schedule.name}」时间 ${schedule.time}，点击快速调整`,
    onClick: (event) => openTimeQuick(event.currentTarget, schedule),
  }, h('span', { class: 'time-main', text: schedule.time || '--:--' }), icon('chevronDown', 12));
  const bellBtn = h('button', {
    class: 'meta-btn',
    type: 'button',
    title: '点击快速更换铃声',
    'aria-label': `当前铃声 ${bellLabel(state, schedule.bellId)}，点击更换`,
    onClick: (event) => openBellQuick(event.currentTarget, schedule),
  }, icon('bell', 13), h('span', { class: 'meta-btn-text', text: bellLabel(state, schedule.bellId) }), icon('chevronDown', 11));
  const volumeBtn = h('button', {
    class: 'meta-btn',
    type: 'button',
    title: '点击调整该日程音量',
    'aria-label': `当前音量 ${volumeText(state, schedule)}，点击调整`,
    onClick: (event) => openVolumeQuick(event.currentTarget, schedule),
  }, icon('volume', 13), h('span', { class: 'meta-btn-text', text: volumeText(state, schedule) }), icon('chevronDown', 11));

  return h('div', { class: `schedule-row ${schedule.enabled === false ? 'is-disabled' : ''} ${checked ? 'is-selected' : ''}`.trim() },
    h('div', { class: 'sched-check' }, checkbox),
    h('div', { class: 'sched-time' }, timeBtn, h('span', { class: `type-tag type-${schedule.type || 'custom'}`, text: typeLabel })),
    h('div', { class: 'sched-main' },
      h('div', { class: 'sched-title-row' },
        h('span', { class: 'sched-name', text: schedule.name }),
        schedule.remark ? h('span', { class: 'sched-remark', text: schedule.remark }) : null,
      ),
      h('div', { class: 'sched-meta' },
        h('span', { class: 'meta-item' }, icon('calendar', 13), daysChipText(schedule.days)),
        bellBtn,
        h('span', { class: 'meta-item' }, icon('speaker', 13), targetLabels(state, schedule.targets).join('、')),
        volumeBtn,
      ),
    ),
    h('div', { class: 'sched-actions' }, enableSwitch, auditionBtn, playBtn, editBtn, deleteBtn),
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
      await auditionBell(bell, {
        preferMp3: state.settings?.preferMp3 !== false,
        volume: volumeFollow ? globalDefault : Number(volumeInput.value),
      });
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

  const globalDefault = globalVolume(state);
  let volumeFollow = model.volume === null || model.volume === undefined;
  const volumeValueLabel = h('span', {
    class: 'range-value',
    text: volumeFollow ? `跟随全局 ${globalDefault}%` : `${model.volume}%`,
  });
  const volumeInput = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(volumeFollow ? globalDefault : model.volume),
    'aria-label': '日程音量',
    onInput: (event) => {
      volumeFollow = false;
      volumeValueLabel.textContent = `${event.target.value}%`;
    },
  });
  const volumeFollowBtn = h('button', {
    class: `quick-chip${volumeFollow ? ' is-active' : ''}`.trim(),
    type: 'button',
    onClick: () => {
      volumeFollow = true;
      volumeInput.value = String(globalDefault);
      volumeValueLabel.textContent = `跟随全局 ${globalDefault}%`;
    },
  }, '跟随全局');
  const volumeQuickChips = [0, 30, 60, 80, 100].map((value) => h('button', {
    class: 'quick-chip',
    type: 'button',
    onClick: () => {
      volumeFollow = false;
      volumeInput.value = String(value);
      volumeValueLabel.textContent = `${value}%`;
    },
  }, value === 0 ? '静音' : `${value}%`));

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
    formRow({
      label: '音量覆盖',
      control: h('div', { class: 'form-volume' },
        h('div', { class: 'volume-control' }, volumeInput, volumeValueLabel),
        h('div', { class: 'quick-chips' }, volumeFollowBtn, volumeQuickChips),
      ),
      hint: '「跟随全局」使用总览/顶栏设置的整体音量；单独设置后以本条为准',
    }),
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
    return {
      name: nameInput.value.trim(),
      time: timeInput.value,
      days,
      bellId: bellSelect.value,
      type: typeSelect.value,
      enabled: enabledSwitch.querySelector('input').checked,
      targets,
      volume: volumeFollow ? null : Math.max(0, Math.min(100, Math.round(Number(volumeInput.value)))),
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

/* -------------------------------------------------------------- 批量改铃声/音量 */

function openBulkBellDialog(ctx) {
  const state = getState();
  if (!state) return;
  if (!selection.size) {
    toast('请先勾选要修改的日程', { type: 'warn' });
    return;
  }
  const ids = [...selection];
  const firstSelected = (state.schedules || []).find((item) => ids.includes(item.id));
  const picker = createBellPicker({
    state,
    selectedId: firstSelected?.bellId || (state.bells || [])[0]?.id || '',
    auditionVolume: globalVolume(state),
  });
  const content = h('div', { class: 'form-grid' },
    h('p', { class: 'muted small', text: `将把选中的 ${ids.length} 条日程统一换成下面选中的铃声：` }),
    picker.el,
    h('p', { class: 'muted small', text: '点铃声即可选中；右侧喇叭按钮可按全局音量试听。' }),
  );
  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const okBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), `应用到 ${ids.length} 条`);
  const modal = openModal({ title: '批量更换铃声', content, footer: h('div', { class: 'modal-actions' }, cancelBtn, okBtn), size: 'md' });
  cancelBtn.addEventListener('click', () => modal.close());

  okBtn.addEventListener('click', async () => {
    const bellId = picker.getValue();
    if (!bellId) {
      toast('请选择一个铃声', { type: 'warn' });
      return;
    }
    setBusy(okBtn, true);
    try {
      const res = await api.bulkSchedules({ action: 'bell', ids, bellId });
      selection.clear();
      if (res && res.state) applySnapshot(res, 'mutation');
      toast(`已为 ${res?.affected ?? ids.length} 条日程更换铃声`, { type: 'success' });
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(okBtn, false);
    }
  });
}

function openBulkVolumeDialog(ctx) {
  const state = getState();
  if (!state) return;
  if (!selection.size) {
    toast('请先勾选要修改的日程', { type: 'warn' });
    return;
  }
  const ids = [...selection];
  const firstSelected = (state.schedules || []).find((item) => ids.includes(item.id));
  const global = globalVolume(state);
  let follow = false;
  const label = h('span', { class: 'range-value', text: `${global}%` });
  const slider = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(global),
    'aria-label': '批量日程音量',
    onInput: (event) => {
      follow = false;
      label.textContent = `${event.target.value}%`;
    },
  });
  const followBtn = h('button', {
    class: 'quick-chip',
    type: 'button',
    onClick: () => {
      follow = true;
      slider.value = String(global);
      label.textContent = `跟随全局 ${global}%`;
    },
  }, '跟随全局');
  const chips = [0, 30, 60, 80, 100].map((value) => h('button', {
    class: 'quick-chip',
    type: 'button',
    onClick: () => {
      follow = false;
      slider.value = String(value);
      label.textContent = `${value}%`;
    },
  }, value === 0 ? '静音' : `${value}%`));
  const auditionBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('volume', 15), '按此音量试听');
  auditionBtn.addEventListener('click', async () => {
    const bell = findBell(state, firstSelected?.bellId || '');
    if (!bell) {
      toast('选中日程都没有关联铃声', { type: 'warn' });
      return;
    }
    try {
      await auditionBell(bell, {
        preferMp3: state.settings?.preferMp3 !== false,
        volume: follow ? global : Number(slider.value),
      });
    } catch (error) {
      toastError(error);
    }
  });

  const content = h('div', { class: 'form-grid' },
    h('p', { class: 'muted small', text: `将把选中的 ${ids.length} 条日程音量统一设置为：` }),
    h('div', { class: 'volume-control' }, slider, label),
    h('div', { class: 'quick-chips' }, followBtn, chips),
    h('p', { class: 'muted small', text: `「跟随全局」表示不单独设置音量，使用当前全局音量 ${global}%。` }),
  );
  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const okBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), `应用到 ${ids.length} 条`);
  const modal = openModal({
    title: '批量设置音量',
    content,
    footer: h('div', { class: 'modal-actions' }, auditionBtn, h('span', { class: 'toolbar-spacer' }), cancelBtn, okBtn),
    size: 'sm',
  });
  cancelBtn.addEventListener('click', () => modal.close());

  okBtn.addEventListener('click', async () => {
    const volume = follow ? null : Number(slider.value);
    setBusy(okBtn, true);
    try {
      const res = await api.bulkSchedules({ action: 'volume', ids, volume });
      selection.clear();
      if (res && res.state) applySnapshot(res, 'mutation');
      toast(volume === null ? `已让 ${res?.affected ?? ids.length} 条日程跟随全局音量` : `已把 ${res?.affected ?? ids.length} 条日程音量设为 ${volume}%`, { type: 'success' });
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(okBtn, false);
    }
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
    h('div', { class: 'quick-chips' }, [-10, -5, -1, 1, 5, 10].map((delta) => h('button', {
      class: 'quick-chip',
      type: 'button',
      onClick: () => { minutesInput.value = String(delta); },
    }, delta > 0 ? `+${delta} 分` : `${delta} 分`))),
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
