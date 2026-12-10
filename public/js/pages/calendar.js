/**
 * 日历页
 * 月历视图 + 调休/假日/自定义覆盖 + 学期起止
 * 数据通过 GET /api/state 的 calendar 字段获取，保存时 PUT /api/calendar 整体替换。
 */

import {
  h,
  dateKey,
  parseDateKey,
  pad2,
  fmtDateCN,
  WEEKDAY_CN,
  isoWeekday,
  addDays,
  startOfDay,
  fmtShortDateTime,
} from '../util.js';
import { icon } from '../icons.js';
import { api } from '../api.js';
import { getState, getRuntime, applySnapshot, serverNow } from '../store.js';
import {
  bellLabel,
  findBell,
  getDayPlan,
  overrideForDate,
  OVERRIDE_KIND_LABEL,
} from '../model.js';
import {
  badge,
  card,
  emptyState,
  formRow,
  openModal,
  pageHead,
  runAction,
  selectControl,
  setBusy,
  toast,
  toastError,
} from '../ui.js';

export const id = 'calendar';
export const title = '日历';

const MONTHS = ['1 月', '2 月', '3 月', '4 月', '5 月', '6 月', '7 月', '8 月', '9 月', '10 月', '11 月', '12 月'];

/** 月历当前浏览位置（独立于快照，跨渲染保留） */
const view = { year: null, month: null };

function ensureView() {
  if (view.year === null || view.month === null) {
    const now = new Date(serverNow());
    view.year = now.getFullYear();
    view.month = now.getMonth();
  }
}

export function render(container, ctx) {
  const state = getState();
  const runtime = getRuntime();
  container.innerHTML = '';
  if (!state) return;
  ensureView();

  const termStart = state.calendar?.termStart || '';
  const termEnd = state.calendar?.termEnd || '';
  const overrides = state.calendar?.overrides || [];
  const plan = getDayPlan(state, runtime);

  container.append(
    pageHead({
      title: '日历',
      desc: '设置学期起止、调休上班、节假日与临时铃声覆盖',
      actions: [
        h('button', {
          class: 'btn btn-ghost',
          type: 'button',
          onClick: () => {
            const now = new Date(serverNow());
            view.year = now.getFullYear();
            view.month = now.getMonth();
            ctx.rerender();
          },
        }, icon('calendar', 16), '回到本月'),
      ],
    }),
    termCard(termStart, termEnd, overrides, ctx),
    monthCard(state, overrides, ctx),
    todayRuleCard(state, runtime, plan),
  );
}

/* ---------------------------------------------------------------- 学期设置 */

function termCard(termStart, termEnd, overrides, ctx) {
  const startInput = h('input', { class: 'input', type: 'date', value: termStart });
  const endInput = h('input', { class: 'input', type: 'date', value: termEnd });
  const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('check', 15), '保存学期');
  saveBtn.addEventListener('click', async () => {
    const start = startInput.value;
    const end = endInput.value;
    if (start && end && start > end) {
      toast('学期结束日期不能早于开始日期', { type: 'warn' });
      return;
    }
    const res = await runAction(saveBtn, () => api.putCalendar({
      termStart: start,
      termEnd: end,
      overrides,
    }));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toast('学期起止已保存', { type: 'success' });
  });

  return card({
    title: '学期起止',
    desc: '仅用于展示与导出，不影响打铃判定',
    iconName: 'school',
    className: 'term-card',
    children: [
      h('div', { class: 'term-row' },
        formRow({ label: '开学日期', control: startInput }),
        formRow({ label: '结束日期', control: endInput }),
        h('div', { class: 'term-actions' }, saveBtn),
      ),
    ],
  });
}

/* ------------------------------------------------------------------ 月历 */

function monthCard(state, overrides, ctx) {
  const { year, month } = view;
  const first = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const offset = (first.getDay() + 6) % 7; // 周一为第一列
  const cells = [];
  const prevMonthDays = new Date(year, month, 0).getDate();

  for (let i = 0; i < offset; i += 1) {
    const day = prevMonthDays - offset + i + 1;
    cells.push({ date: new Date(year, month - 1, day), other: true });
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push({ date: new Date(year, month, day), other: false });
  }
  while (cells.length % 7 !== 0) {
    const day = cells.length - offset - daysInMonth + 1;
    cells.push({ date: new Date(year, month + 1, day), other: true });
  }

  const todayKey = dateKey(new Date(serverNow()));
  const overrideMap = new Map(overrides.map((item) => [item.date, item]));

  const nav = h('div', { class: 'month-nav' },
    h('button', {
      class: 'icon-btn',
      type: 'button',
      'aria-label': '上个月',
      onClick: () => {
        view.month -= 1;
        if (view.month < 0) { view.month = 11; view.year -= 1; }
        ctx.rerender();
      },
    }, icon('chevronLeft', 18)),
    h('div', { class: 'month-title' }, h('strong', { text: `${year} 年 ${MONTHS[month]}` })),
    h('button', {
      class: 'icon-btn',
      type: 'button',
      'aria-label': '下个月',
      onClick: () => {
        view.month += 1;
        if (view.month > 11) { view.month = 0; view.year += 1; }
        ctx.rerender();
      },
    }, icon('chevronRight', 18)),
  );

  const weekHead = h('div', { class: 'cal-weekdays' }, WEEKDAY_CN.map((label, index) => h('span', {
    class: `cal-weekday ${index >= 5 ? 'is-weekend' : ''}`,
    text: label.replace('周', ''),
  })));

  const grid = h('div', { class: 'cal-grid' }, cells.map(({ date, other }) => {
    const key = dateKey(date);
    const override = overrideMap.get(key);
    const dow = isoWeekday(date);
    const isToday = key === todayKey;
    const cell = h('button', {
      type: 'button',
      class: [
        'cal-cell',
        other ? 'is-other' : '',
        isToday ? 'is-today' : '',
        dow >= 6 ? 'is-weekend' : '',
        override ? `has-override kind-${override.kind}` : '',
      ].filter(Boolean).join(' '),
      'aria-label': `${key} ${override ? OVERRIDE_KIND_LABEL[override.kind] || '' : ''}`,
      onClick: () => openDayEditor(key, ctx),
    },
    h('span', { class: 'cal-day', text: String(date.getDate()) }),
    override
      ? h('span', { class: `cal-mark mark-${override.kind}` }, h('span', { text: OVERRIDE_KIND_LABEL[override.kind] || '调整' }))
      : null,
    override && override.extra && override.extra.length
      ? h('span', { class: 'cal-extra-dot', title: `额外铃声 ${override.extra.length} 条` })
      : null,
    override?.name ? h('span', { class: 'cal-name', text: override.name }) : null,
    );
    return cell;
  }));

  return card({
    title: '教学日历',
    desc: `已设置 ${overrides.length} 个调整日`,
    iconName: 'calendar',
    className: 'calendar-card',
    actions: [
      h('div', { class: 'cal-legend' },
        h('span', { class: 'legend-item' }, h('span', { class: 'legend-dot kind-holiday' }), '假日'),
        h('span', { class: 'legend-item' }, h('span', { class: 'legend-dot kind-workday' }), '调休上班'),
        h('span', { class: 'legend-item' }, h('span', { class: 'legend-dot kind-custom' }), '自定义'),
      ),
    ],
    children: [nav, weekHead, grid],
  });
}

/* ------------------------------------------------------------- 今日生效说明 */

function todayRuleCard(state, runtime, plan) {
  const dayTypeLabel = {
    school: '正常上课日',
    weekend: '周末休息',
    holiday: '节假日',
    workday: '调休工作日',
    custom: '自定义调整',
  }[plan.dayType] || '正常上课日';

  const override = plan.override || overrideForDate(state, plan.date);
  const rows = [
    h('div', { class: 'rule-row' }, icon('calendar', 15), h('span', { text: `今天（${plan.date}）按「${dayTypeLabel}」执行` })),
  ];
  if (override) {
    rows.push(h('div', { class: 'rule-row' }, icon('info', 15), h('span', { text: `调整说明：${override.name || OVERRIDE_KIND_LABEL[override.kind]}` })));
    if (override.skip && override.skip.length) {
      rows.push(h('div', { class: 'rule-row' }, icon('mute', 15), h('span', { text: `跳过 ${override.skip.length} 条常规日程` })));
    }
    if (override.extra && override.extra.length) {
      rows.push(h('div', { class: 'rule-row' }, icon('bell', 15), h('span', { text: `附加 ${override.extra.length} 条临时铃声` })));
    }
  }
  if (plan.notes && plan.notes.length) {
    rows.push(h('div', { class: 'rule-row' }, icon('info', 15), h('span', { text: plan.notes.join('；') })));
  }
  rows.push(h('div', { class: 'rule-row' }, icon('schedule', 15), h('span', { text: `今日共 ${plan.items.length} 条打铃安排` })));

  return card({
    title: '今日生效规则',
    iconName: 'info',
    className: 'rule-card',
    children: rows,
  });
}

/* ---------------------------------------------------------------- 覆盖编辑 */

function openDayEditor(key, ctx) {
  const state = getState();
  if (!state) return;
  const date = parseDateKey(key);
  const existing = overrideForDate(state, key);
  const schedules = (state.schedules || []).slice().sort((a, b) => String(a.time).localeCompare(String(b.time)));

  const kindState = { kind: existing ? existing.kind : 'none' };
  const kindPicker = h('div', { class: 'kind-picker', role: 'group', 'aria-label': '选择调整类型' },
    [
      { value: 'none', label: '不调整' },
      { value: 'holiday', label: '假日' },
      { value: 'workday', label: '调休上班' },
      { value: 'custom', label: '自定义' },
    ].map((option) => {
      const btn = h('button', {
        type: 'button',
        class: `kind-chip ${kindState.kind === option.value ? 'is-active' : ''}`,
        'aria-pressed': kindState.kind === option.value ? 'true' : 'false',
        onClick: () => {
          kindState.kind = option.value;
          kindPicker.querySelectorAll('.kind-chip').forEach((el) => {
            const active = el.dataset.kind === option.value;
            el.classList.toggle('is-active', active);
            el.setAttribute('aria-pressed', active ? 'true' : 'false');
          });
          skipSection.hidden = option.value === 'none' || option.value === 'holiday';
          extraSection.hidden = option.value === 'none';
          nameInput.disabled = option.value === 'none';
        },
      }, option.label);
      btn.dataset.kind = option.value;
      return btn;
    }),
  );

  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '30',
    placeholder: '例如：国庆节、学校运动会',
    value: existing?.name || '',
    disabled: kindState.kind === 'none' ? '' : null,
  });

  // 跳过日程
  const skipSet = new Set(existing?.skip || []);
  const skipSection = h('div', { class: 'form-section' },
    h('div', { class: 'form-section-title', text: '跳过以下日程（可选）' }),
    h('p', { class: 'muted small', text: '仅对「自定义」类型有效；「假日」会自动跳过全部常规日程。' }),
    schedules.length
      ? h('div', { class: 'skip-list' }, schedules.map((schedule) => h('label', { class: 'skip-item' },
        h('input', { type: 'checkbox', class: 'checkbox', value: schedule.id, checked: skipSet.has(schedule.id) ? '' : null }),
        h('span', { class: 'skip-time', text: schedule.time }),
        h('span', { class: 'skip-name', text: schedule.name }),
        badge(bellLabel(state, schedule.bellId), 'info'),
      )))
      : h('p', { class: 'muted small', text: '暂无可跳过的日程' }),
  );

  // 额外铃声
  const extraList = h('div', { class: 'extra-list' });
  function addExtraRow(extra = {}) {
    const timeInput = h('input', { class: 'input', type: 'time', value: extra.time || '08:00' });
    const bellSelect = selectControl(
      (state.bells || []).map((bell) => ({ value: bell.id, label: bell.name })),
      extra.bellId || (state.bells || [])[0]?.id || '',
      {},
    );
    const nameField = h('input', {
      class: 'input',
      type: 'text',
      maxlength: '30',
      placeholder: '铃声名称（如：集合）',
      value: extra.name || '',
    });
    const volumeField = h('input', {
      class: 'input',
      type: 'number',
      min: '0',
      max: '100',
      placeholder: '默认',
      value: extra.volume === null || extra.volume === undefined ? '' : String(extra.volume),
    });
    const row = h('div', { class: 'extra-row' },
      timeInput, bellSelect, nameField, volumeField,
      h('button', {
        class: 'icon-btn danger',
        type: 'button',
        'aria-label': '删除此条额外铃声',
        onClick: () => row.remove(),
      }, icon('trash', 15)),
    );
    row.dataset.extra = '1';
    extraList.appendChild(row);
  }
  (existing?.extra || []).forEach(addExtraRow);

  const extraSection = h('div', { class: 'form-section' },
    h('div', { class: 'form-section-head' },
      h('div', { class: 'form-section-title', text: '额外铃声（可选）' }),
      (() => {
        const addBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('plus', 15), '添加铃声');
        addBtn.addEventListener('click', () => addExtraRow());
        return addBtn;
      })(),
    ),
    h('p', { class: 'muted small', text: '额外铃声在「假日 / 自定义」当天也会照常执行。' }),
    extraList,
    !(existing?.extra && existing.extra.length) ? h('p', { class: 'muted small', text: '还没有额外铃声' }) : null,
  );

  if (kindState.kind === 'none' || kindState.kind === 'holiday') skipSection.hidden = true;
  if (kindState.kind === 'none') extraSection.hidden = true;

  const content = h('div', { class: 'form-grid' },
    h('p', { class: 'muted small', text: `${fmtDateCN(date)} · 调整会同时影响当天全部中控台` }),
    formRow({ label: '调整类型', control: kindPicker, required: true }),
    formRow({ label: '调整名称', control: nameInput }),
    skipSection,
    extraSection,
  );

  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '保存调整');
  const deleteBtn = existing
    ? h('button', { class: 'btn btn-danger', type: 'button' }, icon('trash', 15), '删除调整')
    : null;
  const footer = h('div', { class: 'modal-actions' },
    deleteBtn,
    h('span', { class: 'toolbar-spacer' }),
    cancelBtn,
    saveBtn,
  );

  const modal = openModal({
    title: existing ? '编辑日期调整' : '添加日期调整',
    subtitle: key,
    content,
    footer,
    size: 'lg',
  });
  cancelBtn.addEventListener('click', () => modal.close());

  async function saveOverride(nextOverrides) {
    setBusy(saveBtn, true);
    try {
      const res = await api.putCalendar({
        termStart: state.calendar?.termStart || '',
        termEnd: state.calendar?.termEnd || '',
        overrides: nextOverrides,
      });
      if (res && res.state) applySnapshot(res, 'mutation');
      toast('日历调整已保存', { type: 'success' });
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(saveBtn, false);
    }
  }

  function buildOverridesWithoutThisDate() {
    return (state.calendar?.overrides || []).filter((item) => item.date !== key).map((item) => ({ ...item }));
  }

  saveBtn.addEventListener('click', async () => {
    const kind = kindState.kind;
    if (kind === 'none') {
      await saveOverride(buildOverridesWithoutThisDate());
      return;
    }
    const skip = skipSection.hidden
      ? []
      : [...skipSection.querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.value);
    const extra = [...extraList.querySelectorAll('.extra-row')].map((row) => {
      const [timeInput, bellSelect, nameField, volumeField] = row.querySelectorAll('input, select');
      const volumeRaw = volumeField.value.trim();
      return {
        time: timeInput.value,
        bellId: bellSelect.value,
        name: nameField.value.trim() || bellLabel(state, bellSelect.value),
        volume: volumeRaw === '' ? null : Number(volumeRaw),
        targets: ['all'],
      };
    }).filter((item) => item.time && item.bellId);
    if (kind === 'custom' && extra.length === 0 && skip.length === 0) {
      toast('自定义调整至少要「跳过日程」或「添加额外铃声」', { type: 'warn' });
      return;
    }
    const next = buildOverridesWithoutThisDate();
    next.push({ date: key, kind, name: nameInput.value.trim(), skip, extra });
    next.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    await saveOverride(next);
  });

  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      setBusy(deleteBtn, true);
      try {
        const res = await api.putCalendar({
          termStart: state.calendar?.termStart || '',
          termEnd: state.calendar?.termEnd || '',
          overrides: buildOverridesWithoutThisDate(),
        });
        if (res && res.state) applySnapshot(res, 'mutation');
        toast('已删除该日期的调整', { type: 'success' });
        modal.close();
      } catch (error) {
        toastError(error);
      } finally {
        setBusy(deleteBtn, false);
      }
    });
  }
}
