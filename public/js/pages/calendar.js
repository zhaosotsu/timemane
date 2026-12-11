/**
 * 日历页（v1.11 起大幅简化）
 *
 * 规则只有一条：默认每天都会响铃（含周末）；把某一天设为「停铃日」，那一天就不响铃。
 * 数据仍然是 GET /api/state 的 calendar.overrides（kind=holiday），保存走 PUT /api/calendar。
 */

import {
  h,
  dateKey,
  parseDateKey,
  fmtDateCN,
  WEEKDAY_CN,
  isoWeekday,
  addDays,
} from '../util.js';
import { icon } from '../icons.js';
import { api } from '../api.js';
import { getState, getRuntime, applySnapshot, serverNow } from '../store.js';
import { getDayPlan, getDayPlanFor, overrideForDate } from '../model.js';
import { badge, card, emptyState, formRow, openModal, pageHead, setBusy, toast, toastError } from '../ui.js';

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

/** 某天是不是停铃日（只看 kind=holiday） */
function isMuted(override) {
  return Boolean(override && override.kind === 'holiday');
}

function weekdayLabelOf(key) {
  const date = parseDateKey(key);
  return date ? WEEKDAY_CN[isoWeekday(date) - 1] : '';
}

/** 覆盖数组里去掉某天 */
function withoutDate(overrides, key) {
  return (overrides || []).filter((item) => item && item.date !== key).map((item) => ({ ...item }));
}

/** 覆盖数组里把某天设为停铃日 */
function withMute(overrides, key, name) {
  const next = withoutDate(overrides, key);
  next.push({ date: key, kind: 'holiday', name: name || '', skip: [], extra: [] });
  next.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return next;
}

async function putOverrides(overrides, successText, button) {
  const state = getState();
  if (button) setBusy(button, true);
  try {
    const res = await api.putCalendar({
      termStart: state?.calendar?.termStart || '',
      termEnd: state?.calendar?.termEnd || '',
      overrides,
    });
    if (res && res.state) applySnapshot(res, 'mutation');
    if (successText) toast(successText, { type: 'success' });
    return true;
  } catch (error) {
    toastError(error);
    return false;
  } finally {
    if (button) setBusy(button, false);
  }
}

export function render(container, ctx) {
  const state = getState();
  const runtime = getRuntime();
  container.innerHTML = '';
  if (!state) return;
  ensureView();

  const overrides = state.calendar?.overrides || [];
  const plan = getDayPlan(state, runtime);

  container.append(
    pageHead({
      title: '日历',
      desc: '默认每天都会响铃；把某一天设为停铃日，那天就不响',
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
    ruleCard(state, plan, overrides, ctx),
    monthCard(state, overrides, ctx),
    stopDaysCard(state, overrides, ctx),
  );
}

/* -------------------------------------------------------------- 响铃规则 */

function ruleCard(state, plan, overrides, ctx) {
  const todayKey = plan.date;
  const tomorrowKey = dateKey(addDays(new Date(serverNow()), 1));
  const todayOverride = overrideForDate(state, todayKey);
  const tomorrowOverride = overrideForDate(state, tomorrowKey);
  const todayMuted = isMuted(todayOverride);
  const tomorrowMuted = isMuted(tomorrowOverride);
  const tomorrowPlan = getDayPlanFor(state, tomorrowKey);

  const rows = [
    h('div', { class: 'rule-row' },
      badge('每天响铃', 'ok'),
      h('span', { text: '包括周末在内的每一天，都会按「作息表」执行。' }),
    ),
    h('div', { class: 'rule-row' },
      icon('clock', 15),
      h('span', {
        text: todayMuted
          ? `今天（${todayKey} ${weekdayLabelOf(todayKey)}）：停铃${todayOverride?.name ? `（${todayOverride.name}）` : ''}，不响铃`
          : `今天（${todayKey} ${weekdayLabelOf(todayKey)}）：正常响铃，共 ${plan.items.length} 条`,
      }),
      todayMuteButton(state, todayKey, todayMuted, overrides),
    ),
    h('div', { class: 'rule-row' },
      icon('timer', 15),
      h('span', {
        text: tomorrowMuted
          ? `明天（${tomorrowKey} ${weekdayLabelOf(tomorrowKey)}）：停铃${tomorrowOverride?.name ? `（${tomorrowOverride.name}）` : ''}，不响铃`
          : `明天（${tomorrowKey} ${weekdayLabelOf(tomorrowKey)}）：正常响铃，共 ${tomorrowPlan.items.filter((item) => item.enabled).length} 条`,
      }),
      todayMuteButton(state, tomorrowKey, tomorrowMuted, overrides, '明天'),
    ),
  ];

  return card({
    title: '响铃规则',
    desc: '只有「停铃日」例外',
    iconName: 'info',
    className: 'rule-card',
    actions: [
      h('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        onClick: () => ctx.navigate('schedules'),
      }, '去作息表'),
    ],
    children: rows,
  });
}

/** 今天/明天 一键停铃/恢复 */
function todayMuteButton(state, key, muted, overrides, prefix = '今天') {
  const btn = h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
  }, icon(muted ? 'bell' : 'mute', 15), muted ? '恢复响铃' : '停铃');
  btn.addEventListener('click', async () => {
    const next = muted ? withoutDate(overrides, key) : withMute(overrides, key, '');
    await putOverrides(next, `${prefix}已${muted ? '恢复响铃' : '停铃'}`, btn);
  });
  return btn;
}

/* ---------------------------------------------------------------- 月历 */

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
  const overrideMap = new Map((overrides || []).filter((o) => o && o.date).map((item) => [item.date, item]));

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

  const weekHead = h('div', { class: 'cal-weekdays' }, WEEKDAY_CN.map((label) => h('span', {
    class: 'cal-weekday',
    text: label.replace('周', ''),
  })));

  const grid = h('div', { class: 'cal-grid' }, cells.map(({ date, other }) => {
    const key = dateKey(date);
    const override = overrideMap.get(key);
    const muted = isMuted(override);
    const isToday = key === todayKey;
    return h('button', {
      type: 'button',
      class: [
        'cal-cell',
        other ? 'is-other' : '',
        isToday ? 'is-today' : '',
        muted ? 'has-override kind-holiday' : '',
      ].filter(Boolean).join(' '),
      'aria-label': `${key} ${muted ? '停铃日' : '正常响铃'}`,
      onClick: () => openDayEditor(key, ctx),
    },
    h('span', { class: 'cal-day', text: String(date.getDate()) }),
    muted
      ? h('span', { class: 'cal-mark mark-holiday' }, h('span', { text: '停铃' }))
      : null,
    muted && override?.name ? h('span', { class: 'cal-name', text: override.name }) : null,
    );
  }));

  return card({
    title: '停铃日历',
    desc: '点某一天 → 设为停铃日或恢复响铃',
    iconName: 'calendar',
    className: 'calendar-card',
    actions: [
      h('div', { class: 'cal-legend' },
        h('span', { class: 'legend-item' }, h('span', { class: 'legend-dot kind-holiday' }), '停铃日'),
      ),
    ],
    children: [nav, weekHead, grid],
  });
}

/* ------------------------------------------------------------- 停铃日列表 */

function stopDaysCard(state, overrides, ctx) {
  const todayKey = dateKey(new Date(serverNow()));
  const list = (overrides || [])
    .filter((item) => item && item.date && isMuted(item))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const rows = list.map((item) => {
    const past = item.date < todayKey;
    const row = h('div', { class: 'stop-day-row' },
      h('span', { class: 'stop-day-date', text: item.date }),
      h('span', { class: 'stop-day-week', text: weekdayLabelOf(item.date) }),
      h('span', { class: 'stop-day-name', text: item.name || '停铃' }),
      past ? badge('已过去', 'neutral') : (item.date === todayKey ? badge('今天', 'warn') : null),
      h('span', { class: 'toolbar-spacer' }),
      h('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        onClick: async () => {
          const ok = await putOverrides(withoutDate(overrides, item.date), `${item.date} 已恢复响铃`);
          if (ok) ctx.rerender();
        },
      }, icon('bell', 15), '恢复响铃'),
    );
    return row;
  });

  return card({
    title: '停铃日',
    desc: list.length ? `共 ${list.length} 天不响铃` : '还没有停铃日：每天都会响铃',
    iconName: 'mute',
    className: 'stop-days-card',
    children: list.length
      ? [h('div', { class: 'stop-day-list' }, rows)]
      : [emptyState({
        iconName: 'bell',
        title: '每天都响铃',
        desc: '遇到节假日时，点日历上的日期设为「停铃日」即可；也可以直接在上方点「明天停铃」。',
        compact: true,
      })],
  });
}

/* ---------------------------------------------------------------- 日期编辑 */

function openDayEditor(key, ctx) {
  const state = getState();
  if (!state) return;
  const existing = overrideForDate(state, key);
  const initiallyMuted = isMuted(existing);
  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '30',
    placeholder: '例如：国庆节、校运会（可不填）',
    value: existing?.name || '',
  });

  const choice = { muted: initiallyMuted };
  const normalChip = h('button', {
    type: 'button',
    class: `kind-chip ${choice.muted ? '' : 'is-active'}`,
    'aria-pressed': choice.muted ? 'false' : 'true',
  }, '正常响铃');
  const muteChip = h('button', {
    type: 'button',
    class: `kind-chip ${choice.muted ? 'is-active' : ''}`,
    'aria-pressed': choice.muted ? 'true' : 'false',
  }, '停铃');
  function select(muted) {
    choice.muted = muted;
    normalChip.classList.toggle('is-active', !muted);
    normalChip.setAttribute('aria-pressed', muted ? 'false' : 'true');
    muteChip.classList.toggle('is-active', muted);
    muteChip.setAttribute('aria-pressed', muted ? 'true' : 'false');
    nameInput.disabled = !muted;
  }
  normalChip.addEventListener('click', () => select(false));
  muteChip.addEventListener('click', () => select(true));
  nameInput.disabled = !choice.muted;

  const content = h('div', { class: 'form-grid' },
    h('p', { class: 'muted small', text: `${fmtDateCN(parseDateKey(key) || new Date())} · 修改后立刻对所有中控台生效` }),
    formRow({ label: '这一天', control: h('div', { class: 'kind-picker', role: 'group' }, normalChip, muteChip) }),
    formRow({ label: '名称（可选）', control: nameInput, hint: '只是为了方便自己记，例如「国庆节」。' }),
  );

  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '保存');

  const modal = openModal({
    title: existing ? '编辑这一天' : '设置这一天',
    subtitle: key,
    content,
    footer: h('div', { class: 'modal-actions' }, cancelBtn, h('span', { class: 'toolbar-spacer' }), saveBtn),
    size: 'sm',
  });
  cancelBtn.addEventListener('click', () => modal.close());

  saveBtn.addEventListener('click', async () => {
    const overrides = state.calendar?.overrides || [];
    const next = choice.muted
      ? withMute(overrides, key, nameInput.value.trim())
      : withoutDate(overrides, key);
    const ok = await putOverrides(next, choice.muted ? '已设为停铃日' : '已恢复响铃', saveBtn);
    if (ok) {
      modal.close();
      ctx.rerender();
    }
  });
}
