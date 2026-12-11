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
  debounce,
} from '../util.js';
import { icon } from '../icons.js';
import { api } from '../api.js';
import { getState, getRuntime, applySnapshot, store } from '../store.js';
import {
  bellLabel,
  findBell,
  findSpeaker,
  targetLabels,
  SCHEDULE_TYPE_LABEL,
  OVERRIDE_KIND_LABEL,
} from '../model.js';
import {
  badge,
  card,
  confirmDialog,
  emptyState,
  formRow,
  loadingBlock,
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

/* ==========================================================================
   v1.9：正式铃状态 / 按节次生成 / 作息校验 / AI 调整课表
   ========================================================================== */

/** 作息生成默认参数（与 src/core/timetable.js 的 TIMETABLE_DEFAULTS 保持一致） */
const TIMETABLE_DEFAULTS = {
  wakeTime: '06:30',
  readingStart: '07:00',
  readingMinutes: 40,
  includeReading: true,
  includePreFirst: false,
  preMinutes: 10,
  morningStart: '07:50',
  morningPeriods: 4,
  periodMinutes: 45,
  breakMinutes: 10,
  /** 第几节之后用「大课间」（0=关闭） */
  longBreakAfterPeriod: 2,
  longBreakMinutes: 40,
  activityEnabled: true,
  activityAt: '09:50',
  activityName: '课间操',
  includeLunch: false,
  lunchTime: '11:50',
  noonStart: '12:40',
  noonEnd: '13:40',
  afternoonStart: '13:50',
  afternoonPeriods: 3,
  afternoonActivityEnabled: true,
  afternoonActivityAt: '16:40',
  afternoonActivityName: '课外活动',
  dismissTime: '17:30',
  eveningEnabled: true,
  eveningStart: '18:40',
  eveningPeriods: 3,
  eveningPeriodMinutes: 50,
  eveningBreakMinutes: 10,
  lightsOut: '22:00',
  days: [1, 2, 3, 4, 5, 6, 7],
};

/** AI 一句话示例（点击填入输入框） */
const AI_EXAMPLES = [
  '改成每天响铃',
  '明天停铃',
  '所有铃声顺延 5 分钟',
  '课间改成 10 分钟',
  '打开正式铃',
];

/** AI diff 中日程字段的中文名 */
const AI_FIELD_LABELS = {
  name: '名称',
  time: '时间',
  days: '执行星期',
  bellId: '铃声',
  type: '类型',
  enabled: '启用状态',
  volume: '音量',
  formal: '正式铃',
};

/** AI 调整课表的页面内状态（模块级，跨快照刷新保留预览结果） */
const aiState = {
  instruction: '',
  /** api.aiParse 的返回结果 */
  parse: null,
  /** 最近一次应用后的摘要 */
  applied: null,
  canUndo: false,
  error: '',
};

/** 最近一次 AI 应用记录（sessionStorage：刷新页面后仍能撤销） */
const AI_APPLIED_KEY = 'timemane-ai-applied';
try {
  const storedApplied = JSON.parse(sessionStorage.getItem(AI_APPLIED_KEY) || 'null');
  if (storedApplied && storedApplied.summary) {
    aiState.applied = { summary: storedApplied.summary };
    aiState.canUndo = true;
  }
} catch {
  /* 隐私模式下存储不可用，忽略 */
}

/** 记录/清除「可撤销」的应用摘要 */
function rememberAiApplied(summary) {
  aiState.applied = summary ? { summary } : null;
  aiState.canUndo = Boolean(summary);
  try {
    if (summary) sessionStorage.setItem(AI_APPLIED_KEY, JSON.stringify({ summary, at: Date.now() }));
    else sessionStorage.removeItem(AI_APPLIED_KEY);
  } catch {
    /* 忽略存储失败 */
  }
}

/** AI 服务状态缓存（避免每次渲染都请求） */
let aiStatusCache = null;
let aiStatusRequested = false;
let aiStatusFailed = false;

/** 正式铃设置（带默认值，兼容旧状态） */
function formalBellOf(state) {
  const raw = state?.settings?.formalBell || {};
  const offset = Number(raw.offsetMinutes);
  return {
    enabled: raw.enabled !== false,
    offsetMinutes: Number.isFinite(offset) ? offset : 2,
    bellId: raw.bellId || 'builtin-formal',
    volume: raw.volume === null || raw.volume === undefined ? null : Number(raw.volume),
  };
}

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

/** 列表行里的正式铃标记（跟随全局时不显示） */
function formalMetaText(schedule) {
  const formal = schedule && schedule.formal;
  if (!formal || typeof formal !== 'object') return '';
  if (formal.enabled === false) return '正式铃：关闭';
  const parts = [];
  if (formal.offsetMinutes !== undefined) parts.push(`+${formal.offsetMinutes} 分`);
  if (formal.bellId) parts.push('单独铃声');
  if (formal.volume !== undefined && formal.volume !== null) parts.push(`音量 ${formal.volume}%`);
  return parts.length ? `正式铃：${parts.join(' · ')}` : '';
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
      desc: '每天按作息表打铃；支持行内快速调整、批量换铃/设音量、整体平移、按节次生成与 AI 调整',
      actions: [
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => openAuditDialog() }, icon('shield', 16), '校验作息表'),
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => openTimetableDialog() }, icon('clock', 16), '按节次生成'),
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => openTemplateDialog(ctx) }, icon('template', 16), '从模板生成'),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openEditor(null, ctx) }, icon('plus', 16), '新增日程'),
      ],
    }),
    schedulesStatusBar(state, ctx),
    aiAdjustCard(state, ctx),
    card({
      className: 'schedules-card',
      children: [
        bulkToolbar(schedules, ctx),
        schedules.length ? list(schedules, state, ctx) : emptyState({
          iconName: 'schedule',
          title: '作息表还是空的',
          desc: '可以手动新增日程，或使用「按节次生成」/「从模板生成」快速建好一整天的铃声。',
          actionLabel: '按节次生成',
          onAction: () => openTimetableDialog(),
        }),
      ],
    }),
  );
}

/* -------------------------------------------------------- 正式铃状态信息条 */

/** 页面头部：正式铃状态 chip（点击跳到设置页） */
function schedulesStatusBar(state, ctx) {
  const formal = formalBellOf(state);
  const runtime = getRuntime();
  const todayFormal = runtime?.today?.formal;
  const derivedCount = Number.isFinite(todayFormal?.count) ? todayFormal.count : null;
  const enabledText = formal.enabled
    ? `正式铃：上课后 ${formal.offsetMinutes} 分钟（已开启${derivedCount ? `，今日派生 ${derivedCount} 条` : ''}）`
    : '正式铃：已关闭';
  const chip = h('button', {
    class: `formal-chip${formal.enabled ? ' is-on' : ' is-off'}`,
    type: 'button',
    title: '点击到「设置」调整正式铃',
    onClick: () => ctx.navigate('settings'),
  },
  icon(formal.enabled ? 'bell' : 'mute', 15),
  h('span', { text: enabledText }),
  icon('chevronRight', 12),
  );
  const skipped = Array.isArray(todayFormal?.skipped) ? todayFormal.skipped : [];
  return h('div', { class: 'schedules-info-bar' },
    chip,
    h('span', { class: 'muted small schedules-info-hint' },
      skipped.length
        ? `今日有 ${skipped.length} 条正式铃被跳过：${skipped.slice(0, 2).map((item) => `${item.name || '日程'}（${item.reason || '冲突'}）`).join('；')}`
        : '正式铃由调度器自动派生，作息表里不需要手动添加',
    ),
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

  return h('div', {
    class: `schedule-row ${schedule.enabled === false ? 'is-disabled' : ''} ${checked ? 'is-selected' : ''}`.trim(),
    dataset: { scheduleId: schedule.id },
  },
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
        formalMetaText(schedule) ? h('span', { class: 'meta-item formal-meta' }, icon('bell', 13), formalMetaText(schedule)) : null,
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
    days: [1, 2, 3, 4, 5, 6, 7],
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
    h('button', { type: 'button', class: 'link-btn', onClick: () => setDays(dayPicker, [1, 2, 3, 4, 5, 6, 7]) }, '每天'),
    h('button', { type: 'button', class: 'link-btn', onClick: () => setDays(dayPicker, [1, 2, 3, 4, 5]) }, '周一至周五'),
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

  // 正式铃：默认跟随全局；可单独关闭或覆盖延后/铃声/音量
  const formalCfg = state.settings?.formalBell || {};
  const globalFormalOffset = Number.isFinite(Number(formalCfg.offsetMinutes))
    ? Math.max(1, Math.min(15, Math.round(Number(formalCfg.offsetMinutes))))
    : 2;
  const globalFormalBellId = formalCfg.bellId || 'builtin-formal';
  const globalFormalBellName = (state.bells || []).find((bell) => bell.id === globalFormalBellId)?.name || '正式铃';
  const formalModel = model.formal && typeof model.formal === 'object' ? model.formal : {};
  const formalOffsetInput = h('input', {
    class: 'input',
    type: 'number',
    min: '1',
    max: '15',
    step: '1',
    placeholder: `跟随全局（${globalFormalOffset} 分钟）`,
    value: formalModel.offsetMinutes === undefined || formalModel.offsetMinutes === null ? '' : String(formalModel.offsetMinutes),
  });
  const formalBellSelect = selectControl(
    [
      { value: '', label: `跟随全局（${globalFormalBellName}）` },
      ...(state.bells || []).map((bell) => ({ value: bell.id, label: bell.name })),
    ],
    formalModel.bellId || '',
    {},
  );
  const formalVolumeInput = h('input', {
    class: 'input',
    type: 'number',
    min: '0',
    max: '100',
    placeholder: '跟随全局/所属日程',
    value: formalModel.volume === undefined || formalModel.volume === null ? '' : String(formalModel.volume),
  });
  const formalFields = h('div', {
    class: 'form-grid',
    hidden: formalModel.enabled === false ? true : null,
  },
    h('div', { class: 'form-grid-2' },
      formRow({ label: '正式铃延后', control: formalOffsetInput, hint: '留空 = 跟随全局' }),
      formRow({ label: '正式铃铃声', control: formalBellSelect, hint: '留空 = 跟随全局' }),
    ),
    formRow({ label: '正式铃音量', control: formalVolumeInput, hint: '留空 = 跟随全局 / 所属日程音量' }),
  );
  const formalSwitch = switchField({
    label: '这条日程响正式铃',
    desc: '取消后只响本日程的铃（仅「上课」类型会派生正式铃）',
    checked: formalModel.enabled !== false,
    onChange: (event) => {
      formalFields.hidden = !event.target.checked;
    },
  });

  const form = h('form', { class: 'form-grid', id: 'schedule-form', autocomplete: 'off' },
    formRow({ label: '日程名称', control: nameInput, required: true }),
    h('div', { class: 'form-grid-2' },
      formRow({ label: '打铃时间', control: timeInput, required: true }),
      formRow({ label: '条目类型', control: typeSelect }),
    ),
    formRow({ label: '执行星期', control: h('div', {}, dayPicker, quickDays), hint: '默认每天响铃（周一至周日全选）；也可以只勾选需要的星期。' }),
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
    h('div', { class: 'form-section formal-section' },
      h('div', { class: 'form-section-title', text: '正式铃' }),
      formalSwitch,
      formalFields,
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

  function collectFormal() {
    const on = formalSwitch.querySelector('input').checked;
    if (!on) return { enabled: false };
    const formal = {};
    const offsetRaw = formalOffsetInput.value.trim();
    if (offsetRaw) formal.offsetMinutes = Math.max(1, Math.min(15, Math.round(Number(offsetRaw))));
    if (formalBellSelect.value) formal.bellId = formalBellSelect.value;
    const volumeRaw = formalVolumeInput.value.trim();
    if (volumeRaw) formal.volume = Math.max(0, Math.min(100, Math.round(Number(volumeRaw))));
    return Object.keys(formal).length ? formal : null;
  }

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
      formal: collectFormal(),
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

/* ==========================================================================
   AI 调整课表（解析 → 预览 → 应用 / 撤销）
   ========================================================================== */

/** 读取 AI 服务状态（20 秒内复用缓存；失败后不在本页反复重试） */
let aiStatusFetchedAt = 0;
const AI_STATUS_TTL_MS = 20000;

function ensureAiStatus(ctx) {
  if (aiStatusRequested) return;
  if (aiStatusFailed) return;
  if (aiStatusCache && Date.now() - aiStatusFetchedAt < AI_STATUS_TTL_MS) return;
  aiStatusRequested = true;
  api.aiStatus()
    .then((data) => {
      aiStatusCache = data || null;
      aiStatusFetchedAt = Date.now();
      aiStatusRequested = false;
      ctx.rerender();
    })
    .catch(() => {
      aiStatusRequested = false;
      aiStatusFailed = true;
    });
}

/** AI 配置提示文案 */
function aiHintText(settings, status) {
  if (aiStatusFailed) return 'AI 状态读取失败：解析会回退到本地规则（不联网）';
  if (!status) return '正在读取 AI 配置…';
  if (!status.enabled) return 'AI 未启用：解析用本地规则（不联网），可在「设置 → AI 调整课表」启用';
  if (!status.hasKey) return '未填 API Key：解析用本地规则（不联网），可在「设置 → AI 调整课表」填写';
  return `AI 已启用：${status.model || settings.ai?.model || '默认模型'}${status.baseUrl ? ` · ${status.baseUrl}` : ''}`;
}

function aiAdjustCard(state, ctx) {
  ensureAiStatus(ctx);
  const settings = state.settings || {};

  const textarea = h('textarea', {
    class: 'input ai-textarea',
    rows: '3',
    placeholder: '例如：改成每天响铃 / 明天停铃 / 所有铃声顺延 5 分钟 / 打开正式铃',
    'aria-label': '用一句话描述要调整的内容',
    onInput: (event) => { aiState.instruction = event.target.value; },
  });
  textarea.value = aiState.instruction || '';

  const exampleChips = h('div', { class: 'quick-chips ai-examples' },
    h('span', { class: 'ai-examples-label', text: '示例：' }),
    AI_EXAMPLES.map((text) => h('button', {
      class: 'quick-chip',
      type: 'button',
      onClick: () => {
        textarea.value = text;
        aiState.instruction = text;
        textarea.focus();
      },
    }, text)),
  );

  const parseBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('discover', 15), '解析');
  parseBtn.addEventListener('click', async () => {
    const instruction = textarea.value.trim();
    if (!instruction) {
      toast('请先输入要调整的内容', { type: 'warn' });
      textarea.focus();
      return;
    }
    setBusy(parseBtn, true);
    try {
      const result = await api.aiParse(instruction);
      aiState.instruction = instruction;
      aiState.parse = result || null;
      aiState.applied = null;
      aiState.error = '';
      const status = aiStatusCache;
      if (result && result.source === 'local' && !(status && status.configured)) {
        toast('未配置大模型，已用本地规则解析', { type: 'info', timeout: 2200 });
      }
      ctx.rerender();
    } catch (error) {
      aiState.error = error?.message || '解析失败';
      aiState.parse = null;
      toastError(error);
      ctx.rerender();
    } finally {
      setBusy(parseBtn, false);
    }
  });

  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      parseBtn.click();
    }
  });

  const notReadyNote = aiStatusCache && (!aiStatusCache.enabled || !aiStatusCache.hasKey)
    ? aiBanner('info', '当前未启用大模型：点「解析」会用本地规则（不联网、免费）。要接 DeepSeek 等接口，到「设置 → AI 调整课表」填 Key 并保存。')
    : null;

  const undoBtn = aiState.canUndo && !aiState.applied ? makeUndoAiButton(ctx) : null;

  return card({
    title: 'AI 调整课表',
    desc: '用一句话改课表（AI 或本地规则解析，先预览再应用）',
    iconName: 'edit',
    className: 'ai-card',
    actions: [badge(
      aiStatusCache?.enabled && aiStatusCache?.hasKey ? 'AI 已就绪' : (aiStatusCache?.hasKey ? '已保存 · 未启用' : '本地规则'),
      aiStatusCache?.enabled && aiStatusCache?.hasKey ? 'ok' : 'neutral',
    )],
    children: [
      textarea,
      exampleChips,
      notReadyNote,
      h('div', { class: 'ai-actions' },
        parseBtn,
        undoBtn,
        h('span', { class: 'toolbar-spacer' }),
        h('button', {
          class: 'link-btn',
          type: 'button',
          onClick: () => ctx.navigate('settings'),
        }, '去设置 AI 接口'),
      ),
      h('p', { class: 'ai-hint muted small', text: aiHintText(settings, aiStatusCache) }),
      aiResultSection(state, ctx),
    ],
  });
}

/** AI 解析结果区（来源 / 摘要 / diff 预览 / 应用按钮） */
function aiResultSection(state, ctx) {
  const nodes = [];
  if (aiState.error) nodes.push(aiBanner('danger', aiState.error));
  if (aiState.applied) nodes.push(aiAppliedBanner(ctx));

  const parse = aiState.parse;
  if (!parse) {
    if (!nodes.length) {
      nodes.push(h('p', { class: 'muted small ai-empty', text: '输入一句话后点「解析」，这里会显示解析来源、变更预览与警告。' }));
    }
    return h('div', { class: 'ai-result' }, nodes);
  }

  const sourceBadge = parse.source === 'llm'
    ? badge('AI 解析', 'info', 'sync')
    : badge('本地规则', 'neutral', 'template');
  const operations = Array.isArray(parse.operations) ? parse.operations : [];
  const warnings = Array.isArray(parse.warnings) ? parse.warnings : [];
  const preview = operations.length ? buildAiPreview(state, operations) : null;

  nodes.push(h('div', { class: 'ai-result-head' },
    sourceBadge,
    h('span', { class: 'ai-summary', text: parse.summary || (operations.length ? `解析出 ${operations.length} 个操作` : '没有解析出可执行的变更') }),
    h('span', { class: 'muted small', text: `共 ${operations.length} 个操作` }),
  ));
  if (warnings.length) nodes.push(aiBanner('warn', warnings.join('；')));
  if (parse.message && operations.length === 0) nodes.push(aiBanner('info', parse.message));
  if (!operations.length) {
    nodes.push(h('p', { class: 'muted small', text: '换个说法试试：改成每天响铃 / 明天停铃 / 明天恢复响铃 / 所有铃声顺延 5 分钟。' }));
    return h('div', { class: 'ai-result' }, nodes);
  }

  if (preview) nodes.push(renderAiPreview(state, preview));

  const applyBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '应用变更');
  applyBtn.addEventListener('click', async () => {
    setBusy(applyBtn, true);
    try {
      const res = await api.aiApply(operations);
      if (res && res.ok === false) {
        const message = Array.isArray(res.errors) && res.errors.length
          ? res.errors.join('；')
          : (res.message || '应用失败');
        throw new Error(message);
      }
      if (res && res.state) applySnapshot(res, 'mutation');
      const summary = (res && res.summary) || parse.summary || '已应用调整';
      rememberAiApplied(summary);
      aiState.parse = null;
      aiState.error = '';
      toast(`已应用：${summary}`, { type: 'success' });
      ctx.rerender();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(applyBtn, false);
    }
  });
  nodes.push(h('div', { class: 'ai-apply-row' },
    applyBtn,
    h('span', { class: 'ai-apply-hint muted small', text: '应用后会写入日志，可在上方一键撤销' }),
  ));
  return h('div', { class: 'ai-result' }, nodes);
}

/** 已应用提示条（含撤销按钮） */
function aiAppliedBanner(ctx) {
  return h('div', { class: 'ai-applied' },
    icon('ok', 16),
    h('span', { class: 'ai-applied-text', text: `已应用：${aiState.applied.summary}` }),
    h('span', { class: 'toolbar-spacer' }),
    makeUndoAiButton(ctx),
  );
}

function makeUndoAiButton(ctx) {
  const btn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('shift', 15), '撤销上次调整');
  btn.addEventListener('click', async () => {
    setBusy(btn, true);
    try {
      const res = await api.aiUndo();
      if (res && res.ok === false) throw new Error(res.message || '撤销失败');
      if (res && res.state) applySnapshot(res, 'mutation');
      rememberAiApplied(null);
      toast('已撤销上次调整', { type: 'success' });
      ctx.rerender();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(btn, false);
    }
  });
  return btn;
}

/** 统一提示条 */
function aiBanner(tone, text) {
  const iconName = tone === 'danger' ? 'error' : tone === 'warn' ? 'warn' : 'info';
  return h('div', { class: `ai-banner ai-banner-${tone}` },
    icon(iconName, 15),
    h('span', { text: String(text || '') }),
  );
}

/** diff 预览渲染（每类最多展示 8 条，避免长列表淹没按钮） */
const AI_DIFF_MAX_LINES = 8;

function capDiffLines(lines) {
  if (lines.length <= AI_DIFF_MAX_LINES) return lines;
  const hidden = lines.length - AI_DIFF_MAX_LINES;
  return [
    ...lines.slice(0, AI_DIFF_MAX_LINES),
    h('p', { class: 'ai-diff-more muted small', text: `…还有 ${hidden} 条，应用后可在作息表中查看` }),
  ];
}

function renderAiPreview(state, preview) {
  const { diff, notes } = preview;
  const groups = [];
  const added = diff.added.map((item) => aiDiffLine('added', '+', `${item.time} ${item.name}`, scheduleMetaText(state, item)));
  const removed = diff.removed.map((item) => aiDiffLine('removed', '−', `${item.time} ${item.name}`, ''));
  const updated = diff.updated.map((item) => aiUpdatedLine(state, item));
  const calendar = diff.calendar.map((item) => aiCalendarLine(item));
  const settings = diff.settings.map((item) => aiSettingsLine(item));
  if (added.length) groups.push(aiDiffGroup('新增日程', capDiffLines(added)));
  if (removed.length) groups.push(aiDiffGroup('删除日程', capDiffLines(removed)));
  if (updated.length) groups.push(aiDiffGroup('修改日程', capDiffLines(updated)));
  if (calendar.length) groups.push(aiDiffGroup('日历调整', capDiffLines(calendar)));
  if (settings.length) groups.push(aiDiffGroup('设置变更', capDiffLines(settings)));
  if (notes.length) {
    groups.push(h('div', { class: 'ai-diff-group ai-diff-notes' },
      notes.map((note) => h('p', { class: 'muted small', text: `提示：${note}` })),
    ));
  }
  if (!groups.length) return h('p', { class: 'muted small', text: '解析结果没有可预览的变更。' });
  return h('div', { class: 'ai-diff' }, groups);
}

function aiDiffGroup(title, lines) {
  if (!lines.length) return null;
  return h('div', { class: 'ai-diff-group' },
    h('div', { class: 'ai-diff-group-title', text: title }),
    h('div', { class: 'ai-diff-lines' }, lines),
  );
}

function aiDiffLine(kind, sign, main, meta) {
  return h('div', { class: `ai-diff-line is-${kind}` },
    h('span', { class: 'ai-diff-sign', text: sign }),
    h('span', { class: 'ai-diff-main', text: main }),
    meta ? h('span', { class: 'ai-diff-meta', text: meta }) : null,
  );
}

function aiUpdatedLine(state, entry) {
  const fields = Array.isArray(entry.fields) ? entry.fields : [];
  return h('div', { class: 'ai-diff-line is-updated' },
    h('span', { class: 'ai-diff-sign', text: '~' }),
    h('div', { class: 'ai-updated-body' },
      h('span', { class: 'ai-diff-main', text: `${entry.after?.time || entry.before?.time || ''} ${entry.name || entry.after?.name || ''}` }),
      h('div', { class: 'ai-diff-fields' }, fields.map((field) => h('span', { class: 'ai-diff-field' },
        h('span', { class: 'ai-field-label', text: `${AI_FIELD_LABELS[field] || field}：` }),
        h('span', { class: 'ai-field-before', text: formatAiValue(state, field, entry.before?.[field]) }),
        h('span', { class: 'ai-field-arrow', text: ' → ' }),
        h('span', { class: 'ai-field-after', text: formatAiValue(state, field, entry.after?.[field]) }),
      ))),
    ),
  );
}

function aiCalendarLine(entry) {
  if (entry.action === 'remove') {
    return aiDiffLine('removed', '−', `${entry.date} 恢复响铃`, '');
  }
  const label = entry.kind === 'holiday' ? '设为停铃日（不响铃）' : (OVERRIDE_KIND_LABEL[entry.kind] || '调整');
  return aiDiffLine(entry.action === 'add' ? 'added' : 'updated', entry.action === 'add' ? '+' : '~',
    `${entry.date} ${label}${entry.name ? `（${entry.name}）` : ''}`, '');
}

function aiSettingsLine(entry) {
  if (entry.key === 'formalBell') {
    const before = entry.before || {};
    const after = entry.after || {};
    const parts = [`${before.enabled !== false ? '开启' : '关闭'} → ${after.enabled !== false ? '开启' : '关闭'}`];
    if (Number(before.offsetMinutes) !== Number(after.offsetMinutes)) {
      parts.push(`延后 ${Number(before.offsetMinutes) || 2} → ${Number(after.offsetMinutes) || 2} 分钟`);
    }
    return aiDiffLine('updated', '~', `正式铃：${parts.join('，')}`, '');
  }
  if (entry.key === 'timetable') return aiDiffLine('updated', '~', '节次配置：已更新', '');
  return aiDiffLine('updated', '~', `设置 ${entry.key}：已更新`, '');
}

function scheduleMetaText(state, schedule) {
  const parts = [SCHEDULE_TYPE_LABEL[schedule.type] || schedule.type || '日程'];
  if (schedule.bellId) parts.push(bellLabel(state, schedule.bellId));
  if (Array.isArray(schedule.days) && schedule.days.length && schedule.days.length < 7) {
    parts.push(daysChipText(schedule.days));
  }
  return parts.join(' · ');
}

function formatAiValue(state, field, value) {
  if (field === 'days') return daysChipText(value);
  if (field === 'formal') {
    if (!value || typeof value !== 'object') return '跟随全局';
    if (value.enabled === false) return '不响正式铃';
    const parts = [];
    if (value.offsetMinutes !== undefined) parts.push(`+${value.offsetMinutes} 分`);
    if (value.bellId) parts.push(bellLabel(state, value.bellId));
    if (value.volume !== undefined && value.volume !== null) parts.push(`音量 ${value.volume}%`);
    return parts.length ? parts.join(' · ') : '跟随全局';
  }
  if (field === 'bellId') return bellLabel(state, value);
  if (field === 'type') return SCHEDULE_TYPE_LABEL[value] || value || '—';
  if (field === 'enabled') return value === false ? '停用' : '启用';
  if (field === 'volume') return value === null || value === undefined ? '跟随默认' : `${value}%`;
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

/**
 * 前端本地估算 AI 变更 diff（仅用于预览展示，最终以服务端 aiApply 返回的 diff 为准）
 * 覆盖 shift / setTime / setBell / setVolume / enable / disable / delete /
 * addSchedule / calendar / calendarRemove / formalBell / regenerateTimetable。
 */
function buildAiPreview(state, operations) {
  const diff = { added: [], updated: [], removed: [], calendar: [], settings: [] };
  const notes = [];
  const schedules = (state.schedules || []).map((item) => ({
    ...item,
    days: Array.isArray(item.days) ? [...item.days] : [],
  }));
  const byId = new Map(schedules.map((item) => [item.id, item]));
  const settings = {
    ...(state.settings || {}),
    formalBell: { ...(state.settings?.formalBell || {}) },
  };
  const overrides = (state.calendar?.overrides || []).map((item) => ({ ...item }));

  const pick = (schedule) => ({
    id: schedule.id,
    name: schedule.name,
    time: schedule.time,
    days: Array.isArray(schedule.days) ? [...schedule.days] : [],
    bellId: schedule.bellId,
    type: schedule.type,
    enabled: schedule.enabled !== false,
    volume: schedule.volume === null || schedule.volume === undefined ? null : schedule.volume,
    formal: schedule.formal && typeof schedule.formal === 'object' ? { ...schedule.formal } : null,
  });
  const markUpdated = (before, after) => {
    const fields = ['name', 'time', 'days', 'bellId', 'type', 'enabled', 'volume', 'formal']
      .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
    if (!fields.length) return;
    diff.updated.push({ id: after.id, name: after.name, before: pick(before), after: pick(after), fields });
  };
  const shiftedTime = (time, delta) => {
    const minutes = hmToMinutes(time);
    if (minutes === null) return null;
    const next = minutes + delta;
    if (next < 0 || next > 23 * 60 + 59) return null;
    return `${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`;
  };
  const matchesScope = (schedule, scope) => {
    if (!scope || typeof scope !== 'object') return true;
    if (Array.isArray(scope.ids) && scope.ids.length && !scope.ids.includes(schedule.id)) return false;
    if (Array.isArray(scope.types) && scope.types.length && !scope.types.includes(schedule.type)) return false;
    const minutes = hmToMinutes(schedule.time);
    if (minutes === null) return false;
    if (scope.fromTime && hmToMinutes(scope.fromTime) !== null && minutes < hmToMinutes(scope.fromTime)) return false;
    if (scope.toTime && hmToMinutes(scope.toTime) !== null && minutes > hmToMinutes(scope.toTime)) return false;
    return true;
  };

  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') continue;
    switch (operation.op) {
      case 'shift': {
        const delta = Math.round(Number(operation.minutes) || 0);
        for (const schedule of schedules) {
          if (!matchesScope(schedule, operation.scope)) continue;
          const next = shiftedTime(schedule.time, delta);
          if (!next) {
            notes.push(`「${schedule.name}」（${schedule.time}）平移后可能超出当天范围`);
            continue;
          }
          const before = pick(schedule);
          schedule.time = next;
          markUpdated(before, schedule);
        }
        break;
      }
      case 'setTime': {
        const schedule = byId.get(operation.id);
        if (!schedule) break;
        const before = pick(schedule);
        schedule.time = String(operation.time || schedule.time).slice(0, 5);
        markUpdated(before, schedule);
        break;
      }
      case 'setBell': {
        for (const id of operation.ids || []) {
          const schedule = byId.get(id);
          if (!schedule) continue;
          const before = pick(schedule);
          schedule.bellId = operation.bellId;
          markUpdated(before, schedule);
        }
        break;
      }
      case 'setVolume': {
        for (const id of operation.ids || []) {
          const schedule = byId.get(id);
          if (!schedule) continue;
          const before = pick(schedule);
          schedule.volume = operation.volume === undefined ? null : operation.volume;
          markUpdated(before, schedule);
        }
        break;
      }
      case 'enable':
      case 'disable': {
        for (const id of operation.ids || []) {
          const schedule = byId.get(id);
          if (!schedule) continue;
          const before = pick(schedule);
          schedule.enabled = operation.op === 'enable';
          markUpdated(before, schedule);
        }
        break;
      }
      case 'delete': {
        for (const id of operation.ids || []) {
          const schedule = byId.get(id);
          if (!schedule) continue;
          const index = schedules.findIndex((item) => item.id === schedule.id);
          if (index >= 0) schedules.splice(index, 1);
          diff.removed.push(pick(schedule));
        }
        break;
      }
      case 'addSchedule': {
        const raw = operation.schedule || {};
        const item = {
          id: `preview-${diff.added.length + 1}`,
          name: raw.name || '新日程',
          time: raw.time || '08:00',
          days: Array.isArray(raw.days) && raw.days.length ? [...raw.days] : [...TIMETABLE_DEFAULTS.days],
          bellId: raw.bellId || (state.bells || []).find((bell) => bell.kind === 'builtin')?.id || '',
          type: raw.type || 'class',
          enabled: true,
          volume: raw.volume === undefined ? null : raw.volume,
        };
        schedules.push(item);
        byId.set(item.id, item);
        diff.added.push(pick(item));
        break;
      }
      case 'setDays': {
        const days = Array.isArray(operation.days) && operation.days.length
          ? [...new Set(operation.days)].sort((a, b) => a - b)
          : [1, 2, 3, 4, 5, 6, 7];
        for (const id of operation.ids || []) {
          const schedule = byId.get(id);
          if (!schedule) continue;
          const before = pick(schedule);
          schedule.days = [...days];
          markUpdated(before, schedule);
        }
        break;
      }
      case 'muteDay': {
        const existing = overrides.find((item) => item.date === operation.date);
        if (existing) {
          diff.calendar.push({
            action: 'update',
            date: operation.date,
            kind: 'holiday',
            name: operation.name || '',
            before: { kind: existing.kind, name: existing.name || '' },
          });
          existing.kind = 'holiday';
          existing.name = operation.name || '';
          existing.skip = [];
          existing.extra = [];
        } else {
          overrides.push({ date: operation.date, kind: 'holiday', name: operation.name || '', skip: [], extra: [] });
          diff.calendar.push({ action: 'add', date: operation.date, kind: 'holiday', name: operation.name || '' });
        }
        break;
      }
      case 'unmuteDay':
      case 'calendarRemove': {
        const index = overrides.findIndex((item) => item.date === operation.date);
        if (index >= 0) {
          overrides.splice(index, 1);
          diff.calendar.push({ action: 'remove', date: operation.date });
        }
        break;
      }
      case 'setScheduleFormal': {
        for (const id of operation.ids || []) {
          const schedule = byId.get(id);
          if (!schedule) continue;
          const before = pick(schedule);
          const next = schedule.formal && typeof schedule.formal === 'object' ? { ...schedule.formal } : {};
          if (operation.enabled === false) next.enabled = false;
          else if (operation.enabled === true) delete next.enabled;
          for (const key of ['offsetMinutes', 'bellId', 'volume']) {
            if (!Object.prototype.hasOwnProperty.call(operation, key)) continue;
            const value = operation[key];
            if (value === null) delete next[key];
            else if (key === 'volume') next.volume = value;
            else next[key] = value;
          }
          schedule.formal = Object.keys(next).length ? next : null;
          markUpdated(before, schedule);
        }
        break;
      }
      case 'calendar': {
        if (operation.kind === 'holiday') {
          const existing = overrides.find((item) => item.date === operation.date);
          if (existing) {
            existing.kind = 'holiday';
            existing.name = operation.name || '';
            existing.skip = [];
            existing.extra = [];
            diff.calendar.push({ action: 'update', date: operation.date, kind: 'holiday', name: operation.name || '', before: { kind: 'holiday', name: '' } });
          } else {
            overrides.push({ date: operation.date, kind: 'holiday', name: operation.name || '', skip: [], extra: [] });
            diff.calendar.push({ action: 'add', date: operation.date, kind: 'holiday', name: operation.name || '' });
          }
        } else {
          const index = overrides.findIndex((item) => item.date === operation.date);
          if (index >= 0) {
            overrides.splice(index, 1);
            diff.calendar.push({ action: 'remove', date: operation.date });
          }
        }
        break;
      }
      case 'formalBell': {
        const before = {
          enabled: settings.formalBell.enabled !== false,
          offsetMinutes: Number(settings.formalBell.offsetMinutes) || 2,
        };
        const after = { ...before };
        if (typeof operation.enabled === 'boolean') {
          settings.formalBell.enabled = operation.enabled;
          after.enabled = operation.enabled;
        }
        if (Number.isInteger(operation.offsetMinutes)) {
          settings.formalBell.offsetMinutes = operation.offsetMinutes;
          after.offsetMinutes = operation.offsetMinutes;
        }
        diff.settings.push({ key: 'formalBell', before, after });
        break;
      }
      case 'regenerateTimetable': {
        const mode = operation.mode === 'append' ? 'append' : 'replace';
        diff.settings.push({ key: 'timetable', before: null, after: { mode } });
        notes.push(mode === 'replace'
          ? '将按节次配置重新生成并替换全部日程，具体条目请以「按节次生成」的预览为准'
          : '将按节次配置追加生成日程，具体条目请以「按节次生成」的预览为准');
        break;
      }
      default:
        notes.push('存在暂不支持预览的操作，应用后请查看日志确认结果');
    }
  }
  return { diff, notes };
}

/* ==========================================================================
   按节次生成作息表
   ========================================================================== */

function openTimetableDialog() {
  const state = getState();
  if (!state) return;
  const savedConfig = state.settings?.timetable?.config;
  const config = {
    ...TIMETABLE_DEFAULTS,
    ...(savedConfig && typeof savedConfig === 'object' ? savedConfig : {}),
  };
  if (!Array.isArray(config.days) || !config.days.length) config.days = [...TIMETABLE_DEFAULTS.days];

  const mode = { value: 'append' };
  const preview = {
    loading: true,
    data: null,
    error: '',
    existing: (state.schedules || []).length,
  };
  let previewToken = 0;

  /* ---- 表单控件工厂 ---- */
  function timeField(key, label, hint = '') {
    const input = h('input', {
      class: 'input',
      type: 'time',
      value: config[key] || '',
      onChange: (event) => {
        config[key] = event.target.value;
        schedulePreview();
      },
    });
    return formRow({ label, control: input, hint });
  }

  function numberField(key, label, { min = 0, max = 99, step = 1, hint = '', suffix = '' } = {}) {
    const input = h('input', {
      class: 'input',
      type: 'number',
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(config[key] ?? ''),
      onChange: (event) => {
        const value = Number(event.target.value);
        config[key] = Number.isFinite(value) ? value : config[key];
        schedulePreview();
      },
    });
    return formRow({ label: suffix ? `${label}（${suffix}）` : label, control: input, hint });
  }

  function textField(key, label, hint = '') {
    const input = h('input', {
      class: 'input',
      type: 'text',
      maxlength: '40',
      value: config[key] || '',
      onChange: (event) => {
        config[key] = event.target.value;
        schedulePreview();
      },
    });
    return formRow({ label, control: input, hint });
  }

  function boolField(key, label, desc = '') {
    return switchField({
      label,
      desc,
      checked: config[key] === true,
      onChange: (event) => {
        config[key] = event.target.checked;
        schedulePreview();
      },
    });
  }

  function section(title, children) {
    return h('section', { class: 'tt-section form-section' },
      h('div', { class: 'form-section-title', text: title }),
      h('div', { class: 'tt-section-grid' }, children),
    );
  }

  /* ---- 执行星期 ---- */
  const dayPicker = h('div', { class: 'day-picker' },
    WEEKDAY_CN.map((label, index) => {
      const day = index + 1;
      const active = config.days.includes(day);
      const btn = h('button', {
        type: 'button',
        class: `day-chip${active ? ' is-active' : ''}`,
        'aria-pressed': active ? 'true' : 'false',
        onClick: () => {
          const set = new Set(config.days || []);
          if (set.has(day)) set.delete(day);
          else set.add(day);
          config.days = [...set].sort((a, b) => a - b);
          btn.classList.toggle('is-active', config.days.includes(day));
          btn.setAttribute('aria-pressed', config.days.includes(day) ? 'true' : 'false');
          schedulePreview();
        },
      }, label);
      return btn;
    }),
  );

  const groups = h('div', { class: 'tt-groups' },
    section('起床', [
      timeField('wakeTime', '起床时间'),
    ]),
    section('早读', [
      boolField('includeReading', '启用早读', '关闭后不生成早读与早读结束铃'),
      timeField('readingStart', '早读开始'),
      numberField('readingMinutes', '早读时长', { min: 0, max: 90, suffix: '分钟' }),
    ]),
    section('上午', [
      timeField('morningStart', '上午上课时间'),
      numberField('morningPeriods', '上午节数', { min: 0, max: 8, suffix: '节' }),
      numberField('periodMinutes', '每节课时长', { min: 20, max: 90, suffix: '分钟' }),
      numberField('breakMinutes', '普通课间', { min: 0, max: 30, suffix: '分钟' }),
      numberField('longBreakAfterPeriod', '大课间在第几节后', { min: 0, max: 16, hint: '0 表示不使用大课间' }),
      numberField('longBreakMinutes', '大课间时长', { min: 0, max: 120, suffix: '分钟' }),
      boolField('includePreFirst', '课前预备铃', '第一节课前提前几分钟响预备铃'),
      numberField('preMinutes', '预备提前', { min: 0, max: 30, suffix: '分钟' }),
      boolField('activityEnabled', '课间操'),
      timeField('activityAt', '课间操时间'),
      textField('activityName', '课间操名称'),
    ]),
    section('午休', [
      boolField('includeLunch', '生成午餐铃', '默认不生成，避免与最后一节下课撞时间'),
      timeField('lunchTime', '午餐时间'),
      timeField('noonStart', '午休开始'),
      timeField('noonEnd', '午休结束'),
    ]),
    section('下午', [
      timeField('afternoonStart', '下午上课时间'),
      numberField('afternoonPeriods', '下午节数', { min: 0, max: 8, suffix: '节' }),
      boolField('afternoonActivityEnabled', '课外活动'),
      timeField('afternoonActivityAt', '课外活动时间'),
      textField('afternoonActivityName', '活动名称'),
      timeField('dismissTime', '放学时间'),
    ]),
    section('晚自习', [
      boolField('eveningEnabled', '启用晚自习'),
      timeField('eveningStart', '晚自习开始'),
      numberField('eveningPeriods', '晚自习节数', { min: 0, max: 8, suffix: '节' }),
      numberField('eveningPeriodMinutes', '每节时长', { min: 20, max: 90, suffix: '分钟' }),
      numberField('eveningBreakMinutes', '课间', { min: 0, max: 30, suffix: '分钟' }),
    ]),
    section('其他', [
      timeField('lightsOut', '熄灯时间'),
      h('div', { class: 'tt-days-field' },
        h('span', { class: 'field-label', text: '执行星期' }),
        dayPicker,
        h('p', { class: 'muted small', text: '不选任何星期时按周一至周五执行' }),
      ),
    ]),
  );

  /* ---- 预览面板 ---- */
  const previewBox = h('div', { class: 'tt-preview-box' });
  const modeWarning = h('div', { class: 'tt-mode-warning ai-banner ai-banner-danger', hidden: true });
  const applyBtn = h('button', { class: 'btn btn-primary', type: 'button' });

  const modeOptions = h('div', { class: 'tt-modes' },
    [
      { value: 'append', label: '追加到现有日程', desc: '保留现有日程，把生成条目加在后面（推荐）' },
      { value: 'replace', label: '替换全部日程', desc: '清空现有日程后重新生成' },
    ].map((option) => {
      const btn = h('button', {
        type: 'button',
        class: `tt-mode${mode.value === option.value ? ' is-active' : ''}`,
        'aria-pressed': mode.value === option.value ? 'true' : 'false',
        onClick: () => {
          mode.value = option.value;
          updateModeUi();
        },
      },
      h('span', { class: 'tt-mode-label', text: option.label }),
      h('span', { class: 'tt-mode-desc', text: option.desc }),
      );
      btn.dataset.mode = option.value;
      return btn;
    }),
  );

  function updateApplyState() {
    const rows = preview.data?.rows || [];
    applyBtn.disabled = preview.loading || Boolean(preview.error) || rows.length === 0;
  }

  function updateModeUi() {
    modeOptions.querySelectorAll('.tt-mode').forEach((btn) => {
      const active = btn.dataset.mode === mode.value;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const isReplace = mode.value === 'replace';
    modeWarning.hidden = !isReplace;
    if (isReplace) {
      const existing = Number(preview.existing) || 0;
      modeWarning.innerHTML = '';
      modeWarning.append(
        icon('warn', 15),
        h('span', { text: existing > 0
          ? `替换会先清空现有 ${existing} 条日程，再写入新生成的条目（需二次确认，不可撤销）。`
          : '当前作息表为空，替换不会删除任何内容。' }),
      );
    }
    applyBtn.innerHTML = '';
    applyBtn.append(icon(isReplace ? 'trash' : 'check', 16), document.createTextNode(isReplace ? '生成并替换' : '生成并追加'));
    updateApplyState();
  }

  function renderPreview() {
    previewBox.innerHTML = '';
    if (preview.loading) {
      previewBox.appendChild(loadingBlock('正在按节次生成预览…'));
      updateApplyState();
      return;
    }
    if (preview.error) {
      previewBox.appendChild(aiBanner('danger', preview.error));
      updateApplyState();
      return;
    }
    if (!preview.data) {
      previewBox.appendChild(h('p', { class: 'muted small', text: '修改参数后会自动预览。' }));
      updateApplyState();
      return;
    }
    const rows = Array.isArray(preview.data.rows) ? preview.data.rows : [];
    const warnings = Array.isArray(preview.data.warnings) ? preview.data.warnings : [];
    const summary = preview.data.summary || {};
    previewBox.appendChild(h('div', { class: 'tt-preview-head' },
      h('span', { class: 'tt-preview-title', text: '生成预览' }),
      badge(`共 ${rows.length} 个时间点`, 'info'),
      summary.periods ? badge(`上课 ${summary.periods} 节`, 'ok') : null,
      summary.firstTime ? h('span', { class: 'muted small', text: `${summary.firstTime} – ${summary.lastTime || '—'}` }) : null,
    ));
    if (warnings.length) {
      previewBox.appendChild(aiBanner('warn', `有 ${warnings.length} 条提示，请检查下方内容`));
      previewBox.appendChild(h('div', { class: 'tt-warnings' },
        warnings.map((text) => h('p', { class: 'tt-warning-line', text: `· ${text}` })),
      ));
    }
    previewBox.appendChild(h('div', { class: 'tt-rows' },
      rows.map((row) => h('div', { class: 'tt-row' },
        h('span', { class: 'tt-row-time', text: row.time }),
        h('span', { class: 'tt-row-name', text: row.name }),
        h('span', { class: `type-tag type-${row.type || 'custom'}`, text: SCHEDULE_TYPE_LABEL[row.type] || row.type || '日程' }),
      )),
    ));
    updateApplyState();
  }

  async function loadPreview() {
    const current = ++previewToken;
    preview.loading = true;
    preview.error = '';
    renderPreview();
    try {
      const result = await api.timetablePreview({ ...config });
      if (current !== previewToken) return;
      preview.loading = false;
      preview.data = result || null;
      if (result && Number.isFinite(result.existing)) preview.existing = result.existing;
      renderPreview();
      updateModeUi();
    } catch (error) {
      if (current !== previewToken) return;
      preview.loading = false;
      preview.data = null;
      preview.error = error?.message || '预览失败，请稍后重试';
      renderPreview();
    }
  }
  const schedulePreview = debounce(() => loadPreview(), 450);

  /* ---- 生成并写入 ---- */
  async function apply() {
    const rows = preview.data?.rows || [];
    if (!rows.length) {
      toast('预览为空，请先调整参数', { type: 'warn' });
      return;
    }
    if (mode.value === 'replace') {
      const existing = Number(preview.existing) || (getState()?.schedules?.length || 0);
      if (existing > 0) {
        const ok = await confirmDialog({
          title: '确认替换全部日程',
          message: `将清空现有 ${existing} 条日程，并生成 ${rows.length} 条新日程。`,
          detail: '原有的自定义日程会被删除，操作不可撤销；建议先在「设置 → 数据备份」导出备份。',
          confirmText: '清空并生成',
          danger: true,
        });
        if (!ok) return;
      }
    }
    setBusy(applyBtn, true);
    try {
      const res = await api.timetableApply({ ...config }, mode.value);
      if (res && res.state) applySnapshot(res, 'mutation');
      const created = Number(res?.created) || rows.length;
      const removed = Number(res?.removed) || 0;
      toast(`已生成 ${created} 条日程${mode.value === 'replace' && removed ? `，替换原有 ${removed} 条` : ''}`, { type: 'success' });
      if (Array.isArray(res?.warnings) && res.warnings.length) {
        toast(`生成时有 ${res.warnings.length} 条提示`, { type: 'warn', detail: res.warnings.slice(0, 2).join('；') });
      }
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(applyBtn, false);
    }
  }

  const content = h('div', { class: 'tt-dialog' },
    h('div', { class: 'tt-layout' },
      groups,
      h('div', { class: 'tt-side' },
        h('div', { class: 'tt-side-head' },
          h('span', { class: 'tt-side-title' }, icon('clock', 16), h('span', { text: '生成结果' })),
          (() => {
            const btn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('refresh', 15), '刷新预览');
            btn.addEventListener('click', () => loadPreview());
            return btn;
          })(),
        ),
        previewBox,
      ),
    ),
    h('div', { class: 'tt-mode-panel' },
      h('div', { class: 'tt-mode-panel-title', text: '写入方式' }),
      modeOptions,
      modeWarning,
      h('p', { class: 'muted small', text: '生成后可在作息表里逐条微调；要改整份作息可再次生成并选择替换。' }),
    ),
  );

  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const footer = h('div', { class: 'modal-actions' },
    h('span', { class: 'toolbar-spacer' }),
    cancelBtn,
    applyBtn,
  );
  const modal = openModal({
    title: '按节次生成作息表',
    subtitle: '按学校实际作息批量生成一整天的铃声，生成前可实时预览',
    content,
    footer,
    size: 'lg',
  });
  cancelBtn.addEventListener('click', () => modal.close());
  applyBtn.addEventListener('click', apply);
  updateModeUi();
  loadPreview();
}

/* ==========================================================================
   作息表校验
   ========================================================================== */

const AUDIT_LEVEL_META = {
  error: { label: '错误', tone: 'danger', icon: 'error' },
  warn: { label: '提示', tone: 'warn', icon: 'warn' },
  info: { label: '信息', tone: 'neutral', icon: 'info' },
};

function openAuditDialog() {
  const body = h('div', { class: 'audit-body' }, loadingBlock('正在校验作息表…'));
  const refreshBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, icon('refresh', 15), '重新校验');
  const closeBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '关闭');
  const modal = openModal({
    title: '校验作息表',
    subtitle: '检查时间冲突、铃声缺失、正式铃派生等常见问题',
    content: body,
    footer: h('div', { class: 'modal-actions' }, refreshBtn, closeBtn),
    size: 'lg',
  });
  closeBtn.addEventListener('click', () => modal.close());
  refreshBtn.addEventListener('click', () => load());

  async function load() {
    body.innerHTML = '';
    body.appendChild(loadingBlock('正在校验作息表…'));
    try {
      const result = await api.audit();
      body.innerHTML = '';
      body.append(...renderAuditResult(result, modal));
    } catch (error) {
      body.innerHTML = '';
      body.appendChild(aiBanner('danger', error?.message || '校验失败，请稍后重试'));
      toastError(error);
    }
  }
  load();
}

function renderAuditResult(result, modal) {
  const issues = Array.isArray(result?.issues) ? result.issues : [];
  const counts = result?.counts || { error: 0, warn: 0, info: 0 };
  const level = result?.level || (counts.error > 0 ? 'error' : counts.warn > 0 ? 'warn' : 'ok');
  const levelMeta = level === 'error'
    ? { text: '发现问题，需要处理', tone: 'danger' }
    : level === 'warn' ? { text: '有需要关注的提示', tone: 'warn' } : { text: '未发现问题', tone: 'ok' };

  const summary = h('div', { class: 'audit-summary' },
    h('div', { class: 'audit-summary-main' },
      h('span', { class: `audit-summary-icon is-${level}` }, icon(level === 'ok' ? 'ok' : 'warn', 20)),
      badge(levelMeta.text, levelMeta.tone),
    ),
    h('div', { class: 'audit-counts' },
      badge(`错误 ${counts.error || 0}`, 'danger'),
      badge(`提示 ${counts.warn || 0}`, 'warn'),
      badge(`信息 ${counts.info || 0}`, 'neutral'),
    ),
  );

  if (!issues.length) {
    return [summary, emptyState({
      iconName: 'ok',
      title: '未发现问题',
      desc: '作息表的时间安排、铃声引用与正式铃派生检查通过。',
      compact: true,
    })];
  }

  const groups = ['error', 'warn', 'info'].map((levelKey) => {
    const list = issues.filter((issue) => issue.level === levelKey);
    if (!list.length) return null;
    const meta = AUDIT_LEVEL_META[levelKey] || AUDIT_LEVEL_META.info;
    return h('section', { class: `audit-group audit-${levelKey}` },
      h('div', { class: 'audit-group-title' }, icon(meta.icon, 15), h('span', { text: `${meta.label}（${list.length}）` })),
      h('div', { class: 'audit-list' }, list.map((issue) => auditItem(issue, modal))),
    );
  }).filter(Boolean);

  return [summary, ...groups];
}

function auditItem(issue, modal) {
  const meta = AUDIT_LEVEL_META[issue.level] || AUDIT_LEVEL_META.info;
  const actions = [];
  if (issue.scheduleId) {
    const locateBtn = h('button', { class: 'btn btn-ghost btn-sm audit-locate', type: 'button' }, icon('search', 14), '定位');
    locateBtn.addEventListener('click', () => {
      modal?.close();
      setTimeout(() => locateScheduleRow(issue.scheduleId), 220);
    });
    actions.push(locateBtn);
  }
  return h('div', { class: `audit-item audit-item-${issue.level}` },
    h('span', { class: `audit-level audit-level-${issue.level}` }, icon(meta.icon, 14)),
    h('div', { class: 'audit-main' },
      h('span', { class: 'audit-msg', text: issue.message || '' }),
      issue.time ? h('span', { class: 'audit-time mono', text: issue.time }) : null,
    ),
    actions.length ? h('div', { class: 'audit-actions' }, actions) : null,
  );
}

/** 滚动到对应日程行并高亮 */
function locateScheduleRow(scheduleId) {
  const id = String(scheduleId || '');
  const row = Array.from(document.querySelectorAll('.schedule-list .schedule-row'))
    .find((el) => el.dataset.scheduleId === id);
  if (!row) {
    toast('未在当前列表中找到该日程', { type: 'warn' });
    return;
  }
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('is-highlight');
  setTimeout(() => row.classList.remove('is-highlight'), 2600);
}
