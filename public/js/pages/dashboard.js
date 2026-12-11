/**
 * 总览页（Dashboard）
 * 大时钟 / 下一条铃声倒计时 / 今日时间轴 / 播放中状态 / 快捷操作 / 在线设备
 */

import {
  h,
  fmtClock,
  fmtDateCN,
  fmtCountdown,
  fmtRelative,
  daysChipText,
  relativeDayLabel,
  dateKey,
  fmtDuration,
  fmtTimeOfDay,
} from '../util.js';
import { icon, platformIconName } from '../icons.js';
import { api } from '../api.js';
import { getState, getRuntime, serverNow, store, applySnapshot } from '../store.js';
import {
  bellLabel,
  findBell,
  findSpeaker,
  getDayPlan,
  normalizeNext,
  planItemStatus,
  planItemAt,
  playingTargetLabels,
  speakerStatus,
  targetLabels,
  enabledSpeakers,
  runtimeClients,
  clientKey,
} from '../model.js';
import {
  badge,
  card,
  emptyState,
  pageHead,
  runAction,
  switchField,
  toast,
  toastResults,
  toastError,
  selectControl,
} from '../ui.js';
import { auditionBell, stopAudition, isAuditionPlaying, currentAuditionBellId } from '../audio.js';

export const id = 'dashboard';
export const title = '总览';

/** 页面内临时选择（避免 SSE 刷新后回到默认值） */
const dashState = { bellId: null, target: 'all' };

const DAY_TYPE_LABEL = {
  school: '上课日',
  weekend: '周末',
  holiday: '假日',
  workday: '调休工作日',
  custom: '自定义',
};

const STATUS_META = {
  played: { label: '已播放', tone: 'ok' },
  skipped: { label: '已跳过', tone: 'warn' },
  failed: { label: '播放失败', tone: 'danger' },
  missed: { label: '未触发', tone: 'danger' },
  pending: { label: '待播放', tone: 'info' },
};

export function render(view, ctx) {
  const state = getState();
  const runtime = getRuntime();
  view.innerHTML = '';
  if (!state) {
    view.appendChild(card({ children: [h('p', { class: 'muted', text: '正在加载今日数据…' })] }));
    return;
  }

  const now = new Date(serverNow());
  const plan = getDayPlan(state, runtime);
  const nextList = normalizeNext(state, runtime);
  const nextItem = nextList[0] || null;

  view.append(...[
    pageHead({
      title: '总览',
      desc: `${state.settings?.schoolName || '未命名学校'} · ${fmtDateCN(now)}`,
      actions: [
        h('button', {
          class: 'btn btn-ghost',
          type: 'button',
          onClick: () => ctx.navigate('schedules'),
        }, icon('schedule', 16), '作息表'),
        h('button', {
          class: 'btn btn-primary',
          type: 'button',
          onClick: () => ctx.navigate('bells'),
        }, icon('music', 16), '铃声库'),
      ],
    }),
    playingBar(state, runtime, ctx),
    h('div', { class: 'hero-grid' },
      clockCard(state, runtime, now),
      nextCard(state, runtime, nextItem, plan),
    ),
    statRow(state, runtime, plan, ctx),
    h('div', { class: 'dash-columns' },
      h('div', { class: 'dash-col-main' },
        quickActionsCard(state, runtime),
        timelineCard(state, runtime, plan, ctx),
      ),
      h('div', { class: 'dash-col-side' },
        devicesCard(state, runtime, ctx),
        speakerHintCard(state, runtime, ctx),
      ),
    ),
  ].filter(Boolean));
}

/* --------------------------------------------------------------- 播放状态条 */

function playingBar(state, runtime, ctx) {
  const playing = runtime?.playing;
  if (!playing) return null;
  const targets = playingTargetLabels(state, playing);
  const endsAt = Number(playing.endsAtMs);
  const startedAt = Number(playing.startedAtMs) || (playing.startedAt ? Date.parse(playing.startedAt) : NaN);
  const duration = Number(playing.durationMs) || (Number.isFinite(endsAt) && Number.isFinite(startedAt) ? endsAt - startedAt : 0);
  const progress = h('div', { class: 'playing-bar' }, h('span', { class: 'playing-bar-fill', dataset: { playingBar: '' } }));

  const stopBtn = h('button', { class: 'btn btn-danger btn-sm', type: 'button' },
    icon('stop', 15), '全部停止');
  stopBtn.addEventListener('click', async () => {
    const res = await runAction(stopBtn, () => api.stop());
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toastResults(res.results, { successText: '停止播放' });
  });

  return h('section', {
    class: 'card playing-card',
    dataset: {
      playingStart: Number.isFinite(startedAt) ? String(startedAt) : '',
      playingEnd: Number.isFinite(endsAt) ? String(endsAt) : '',
      playingDuration: String(duration || ''),
    },
  },
  h('div', { class: 'playing-main' },
    h('span', { class: 'playing-pulse' }),
    h('div', { class: 'playing-info' },
      h('div', { class: 'playing-title' }, icon('volume', 17), h('strong', { text: playing.bellName || bellLabel(state, playing.bellId) }), badge('正在播放', 'live')),
      h('div', { class: 'playing-meta' },
        h('span', { text: playing.reason || '手动播放' }),
        h('span', { class: 'dot-sep' }),
        h('span', { text: `${targets.join('、')}` }),
        h('span', { class: 'dot-sep' }),
        h('span', { class: 'playing-left', dataset: { playingLeft: '' }, text: fmtCountdown(endsAt - serverNow()) }),
        h('span', { class: 'muted', text: '后结束' }),
      ),
      progress,
    ),
    stopBtn,
  ));
}

/* ------------------------------------------------------------------ 大时钟 */

function clockCard(state, runtime, now) {
  const plan = getDayPlan(state, runtime);
  const dayType = DAY_TYPE_LABEL[plan.dayType] || plan.dayType || '上课日';
  return h('section', { class: 'card clock-card' },
    h('div', { class: 'clock-top' },
      h('span', { class: 'clock-label' }, icon('clock', 15), '服务器时间'),
      badge(dayType, plan.dayType === 'holiday' ? 'warn' : plan.dayType === 'weekend' ? 'neutral' : 'info'),
    ),
    h('div', { class: 'clock-time', dataset: { clock: '' }, text: fmtClock(now) }),
    h('div', { class: 'clock-date', dataset: { todayLabel: '' }, text: fmtDateCN(now) }),
    h('div', { class: 'clock-foot' },
      h('span', { class: 'mode-badges' },
        state.settings?.dryRun ? badge('模拟模式', 'warn', 'moon') : badge('真实播放', 'ok', 'volume'),
        state.settings?.muteAll ? badge('全局静音', 'danger', 'mute') : null,
        runtime?.server?.lanIp ? badge(`局域网 ${runtime.server.lanIp}`, 'neutral', 'wifi') : null,
      ),
      plan.notes && plan.notes.length
        ? h('p', { class: 'plan-note', text: plan.notes.join('；') })
        : null,
    ),
  );
}

/* --------------------------------------------------------------- 下一条铃声 */

function nextCard(state, runtime, nextItem, plan) {
  const content = [];
  if (!nextItem) {
    content.push(emptyState({
      iconName: 'clock',
      title: '暂无后续打铃安排',
      desc: plan.items.length ? '今日计划已全部执行完毕，可查看明日安排。' : '请先在「作息表」中添加日程。',
      compact: true,
    }));
    return h('section', { class: 'card next-card' },
      h('div', { class: 'card-head' }, h('div', { class: 'card-titles' },
        h('h3', { class: 'card-title' }, icon('timer', 18), h('span', { text: '下一条铃声' })),
      )),
      h('div', { class: 'card-body' }, content));
  }

  const dayLabel = relativeDayLabel(nextItem.date, new Date(serverNow()));
  const targets = targetLabels(state, nextItem.targets);
  content.push(
    h('div', { class: 'next-main' },
      h('div', { class: 'next-time-row' },
        h('span', { class: 'next-time', text: nextItem.time }),
        h('span', { class: 'next-day', text: dayLabel }),
      ),
      h('div', { class: 'next-name', text: nextItem.name }),
      h('div', { class: 'next-meta' },
        h('span', { class: 'next-bell' }, icon('bell', 14), nextItem.bellName),
        h('span', { class: 'dot-sep' }),
        h('span', { text: targets.join('、') }),
      ),
    ),
    h('div', { class: 'countdown-box' },
      h('span', { class: 'countdown-label', text: '距离播放' }),
      h('span', { class: 'countdown', dataset: { countdownAt: String(nextItem.atMs) }, text: fmtCountdown(nextItem.atMs - serverNow()) }),
    ),
    h('div', { class: 'next-list' },
      h('span', { class: 'next-list-label', text: '后续' }),
      nextList2(state, runtime),
    ),
  );

  return h('section', { class: 'card next-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'card-titles' },
        h('h3', { class: 'card-title' }, icon('timer', 18), h('span', { text: '下一条铃声' })),
        h('p', { class: 'card-desc', text: '基于服务器时间与调休日历自动计算' }),
      ),
      h('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        onClick: () => window.location.hash = '#/schedules',
      }, '查看全部'),
    ),
    h('div', { class: 'card-body' }, content),
  );
}

function nextList2(state, runtime) {
  const list = normalizeNext(state, runtime).slice(1, 4);
  if (!list.length) return h('span', { class: 'muted', text: '今日暂无更多' });
  return h('div', { class: 'next-chips' }, list.map((item) => h('span', { class: 'next-chip' },
    h('span', { class: 'next-chip-time', text: item.time }),
    h('span', { class: 'next-chip-name', text: item.name }),
  )));
}

/* ---------------------------------------------------------------- 统计数字 */

function statRow(state, runtime, plan, ctx) {
  const done = plan.items.filter((item) => item.fired).length;
  const speakerList = state.speakers || [];
  const onlineSpeakers = speakerList.filter((s) => {
    const status = speakerStatus(runtime, s.id);
    return status && status.online;
  }).length;
  const clients = runtimeClients(runtime);
  const onlineClients = clients.length;

  const stat = (iconName, label, value, hint, onClick) => h('button', {
    class: 'stat-card',
    type: 'button',
    onClick: onClick || null,
    title: onClick ? hint : null,
  },
  h('span', { class: 'stat-icon' }, icon(iconName, 20)),
  h('span', { class: 'stat-body' },
    h('span', { class: 'stat-value', text: String(value) }),
    h('span', { class: 'stat-label', text: label }),
  ),
  h('span', { class: 'stat-hint', text: hint }),
  );

  return h('div', { class: 'stat-grid' },
    stat('schedule', '今日安排', `${plan.items.length} 条`, done ? `已执行 ${done} 条` : '等待执行', () => {
      document.getElementById('today-timeline')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }),
    stat('speaker', '在线音箱', `${onlineSpeakers}/${speakerList.length}`, onlineSpeakers ? '可正常推送' : '暂无在线音箱', () => ctx.navigate('speakers')),
    stat('android', '在线中控台', `${onlineClients} 台`, onlineClients ? '实时同步中' : '本机已连接', () => ctx.navigate('settings')),
    stat('bell', '铃声库', `${(state.bells || []).length} 个`, '内置 + 自定义', () => ctx.navigate('bells')),
  );
}

/* ---------------------------------------------------------------- 快捷操作 */

function quickActionsCard(state, runtime) {
  const settings = state.settings || {};
  const bells = state.bells || [];
  const speakers = enabledSpeakers(state);

  // 保持上次选择（若已删除则回退）
  if (!dashState.bellId || !bells.some((b) => b.id === dashState.bellId)) {
    dashState.bellId = bells[0]?.id || '';
  }
  if (dashState.target !== 'all' && !speakers.some((s) => s.id === dashState.target)) {
    dashState.target = 'all';
  }

  const bellSelect = selectControl(
    bells.map((b) => ({ value: b.id, label: `${b.name}${b.kind === 'builtin' ? '' : `（${fmtDuration(b.durationMs)}）`}` })),
    dashState.bellId,
    { onChange: (event) => { dashState.bellId = event.target.value; } },
  );
  bellSelect.classList.add('input', 'select');

  const targetOptions = [
    { value: 'all', label: '全部音箱' },
    ...speakers.map((s) => ({ value: s.id, label: s.name })),
  ];
  const targetSelect = selectControl(targetOptions, dashState.target, {
    onChange: (event) => { dashState.target = event.target.value; },
  });
  targetSelect.classList.add('input', 'select');

  const playBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('play', 16), '立即播放');
  playBtn.addEventListener('click', async () => {
    const bell = findBell(state, dashState.bellId);
    if (!bell) {
      toast('请先选择铃声', { type: 'warn' });
      return;
    }
    const payload = {
      bellId: bell.id,
      targets: dashState.target === 'all' ? ['all'] : [dashState.target],
      name: bell.name,
    };
    if (settings.muteAll) {
      toast('当前处于全局静音，手动播放不受影响', { type: 'warn' });
    }
    const res = await runAction(playBtn, () => api.play(payload));
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toastResults(res.results, { successText: `播放「${bell.name}」` });
  });

  const auditionBtn = h('button', { class: 'btn btn-ghost', type: 'button' },
    icon('volume', 16), '本机试听');
  auditionBtn.addEventListener('click', async () => {
    const bell = findBell(state, dashState.bellId);
    if (!bell) {
      toast('请先选择铃声', { type: 'warn' });
      return;
    }
    try {
      const playing = await auditionBell(bell, { preferMp3: settings.preferMp3 !== false });
      if (playing) toast(`本机试听：${bell.name}`, { type: 'info' });
    } catch (error) {
      toastError(error);
    }
  });

  const stopBtn = h('button', { class: 'btn btn-danger', type: 'button' }, icon('stop', 16), '全部停止');
  stopBtn.addEventListener('click', async () => {
    const res = await runAction(stopBtn, () => api.stop());
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toastResults(res.results, { successText: '全部停止' });
  });

  // 全局音量（松手后提交，避免频繁写入）
  const volumeValue = Number.isFinite(settings.defaultVolume) ? settings.defaultVolume : 60;
  const volumeLabel = h('span', { class: 'range-value', text: `${volumeValue}%` });
  const volumeInput = h('input', {
    type: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(volumeValue),
    class: 'range',
    'aria-label': '全局音量',
    onInput: (event) => { volumeLabel.textContent = `${event.target.value}%`; },
    onChange: async (event) => {
      const volume = Number(event.target.value);
      const res = await runAction(null, () => api.setVolume(volume));
      if (!res) return;
      if (res.state) applySnapshot(res, 'mutation');
      toast(`全局音量已设为 ${volume}%`, { type: 'success' });
    },
  });

  const muteSwitch = switchField({
    label: '全局静音',
    desc: '到点不发声，但仍记日志',
    checked: Boolean(settings.muteAll),
    onChange: async (event) => {
      const checked = event.target.checked;
      const res = await runAction(null, () => api.patchSettings({ muteAll: checked }));
      if (!res) return;
      if (res.state) applySnapshot(res, 'mutation');
      toast(checked ? '已开启全局静音' : '已关闭全局静音', { type: checked ? 'warn' : 'success' });
    },
  });

  return card({
    title: '快捷操作',
    desc: '手动打铃、全局音量与静音控制',
    iconName: 'dashboard',
    className: 'quick-card',
    children: [
      h('div', { class: 'quick-grid' },
        h('div', { class: 'quick-field' },
          h('span', { class: 'field-label', text: '选择铃声' }), bellSelect),
        h('div', { class: 'quick-field' },
          h('span', { class: 'field-label', text: '播放目标' }), targetSelect),
        h('div', { class: 'quick-buttons' }, playBtn, auditionBtn),
      ),
      h('div', { class: 'quick-row' },
        stopBtn,
        h('div', { class: 'volume-control' },
          icon('volume', 17),
          volumeInput,
          volumeLabel,
        ),
        muteSwitch,
      ),
    ],
  });
}

/* -------------------------------------------------------------- 今日时间轴 */

function timelineCard(state, runtime, plan, ctx) {
  const dateISO = plan.date || dateKey(new Date(serverNow()));
  const nowMs = serverNow();
  const logs = state.logs || [];
  const fired = runtime?.fired?.[dateISO] || [];
  const items = plan.items || [];

  const rows = items.map((item) => {
    const status = planItemStatus(item, { dateISO, runtime, logs, nowMs });
    const meta = STATUS_META[status] || STATUS_META.pending;
    const at = planItemAt(item, dateISO);
    const isNext = status === 'pending' && Number.isFinite(at) && at >= nowMs
      && !items.some((other) => {
        const otherAt = planItemAt(other, dateISO);
        const otherStatus = planItemStatus(other, { dateISO, runtime, logs, nowMs });
        return otherStatus === 'pending' && Number.isFinite(otherAt) && otherAt < at;
      });
    const playBtn = h('button', {
      class: 'icon-btn',
      type: 'button',
      title: '立即播放该铃声',
      'aria-label': '立即播放该铃声',
      disabled: !item.bellId ? '' : null,
    }, icon('play', 16));
    playBtn.addEventListener('click', async () => {
      if (!item.bellId) {
        toast('该条目未关联铃声', { type: 'warn' });
        return;
      }
      const res = await runAction(playBtn, () => api.play({
        bellId: item.bellId,
        targets: item.targets && item.targets.length ? item.targets : ['all'],
        ...(item.volume !== null && item.volume !== undefined ? { volume: item.volume } : {}),
        name: item.name,
      }));
      if (!res) return;
      if (res.state) applySnapshot(res, 'mutation');
      toastResults(res.results, { successText: `播放「${item.name}」` });
    });

    return h('div', { class: `timeline-item status-${status} ${isNext ? 'is-next' : ''}`.trim() },
      h('div', { class: 'timeline-time' },
        h('span', { text: item.time || '--:--' }),
        isNext ? h('span', { class: 'timeline-next-tag', text: '下一条' }) : null,
      ),
      h('div', { class: 'timeline-dot' }),
      h('div', { class: 'timeline-main' },
        h('div', { class: 'timeline-name-row' },
          h('span', { class: 'timeline-name', text: item.name }),
          h('span', { class: 'badge badge-info', text: item.bellName }),
          item.source === 'extra' ? badge('调休附加', 'warn') : null,
          item.source === 'formal' ? badge('正式铃', 'warn', 'bell') : null,
        ),
        h('div', { class: 'timeline-meta' },
          h('span', { text: targetLabels(state, item.targets).join('、') }),
          item.volume !== null && item.volume !== undefined ? h('span', { text: `音量 ${item.volume}%` }) : null,
          h('span', { class: `badge badge-${meta.tone}`, text: meta.label }),
        ),
      ),
      h('div', { class: 'timeline-actions' }, playBtn),
    );
  });

  const body = [];
  if (plan.notes && plan.notes.length) {
    body.push(h('div', { class: 'plan-note plan-note-block' }, icon('info', 15), h('span', { text: plan.notes.join('；') })));
  }
  if (!items.length) {
    body.push(emptyState({
      iconName: 'calendar',
      title: '今天没有打铃安排',
      desc: plan.dayType === 'weekend' || plan.dayType === 'holiday'
        ? '今天为休息日，不执行常规铃声。可在「日历」中设置调休或额外铃声。'
        : '请到「作息表」添加日程，或从模板快速生成。',
      actionLabel: '去作息表',
      onAction: () => ctx.navigate('schedules'),
    }));
  } else {
    body.push(h('div', { class: 'timeline', id: 'today-timeline' }, rows));
    if (plan.estimated) {
      body.push(h('p', { class: 'plan-note', text: '提示：当前为前端兜底估算，最终以服务端 runtime.dayPlan 为准。' }));
    }
  }

  return card({
    title: '今日时间轴',
    desc: `${plan.date} · ${DAY_TYPE_LABEL[plan.dayType] || plan.dayType} · 共 ${items.length} 条`,
    iconName: 'schedule',
    className: 'timeline-card',
    actions: [
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => ctx.navigate('schedules') }, '管理作息表'),
    ],
    children: body,
  });
}

/* ----------------------------------------------------------- 在线设备/提示 */

function devicesCard(state, runtime, ctx) {
  const clients = runtimeClients(runtime);
  const body = [];
  if (!clients.length) {
    body.push(emptyState({
      iconName: 'android',
      title: '暂时没有其它中控台在线',
      desc: '手机与电脑连接同一 WiFi 并打开中控台后，会自动出现在这里。',
      compact: true,
    }));
  } else {
    body.push(h('div', { class: 'client-list' }, clients.map((client) => h('div', { class: 'client-row' },
      h('span', { class: 'client-icon' }, icon(platformIconName(client.platform), 18)),
      h('span', { class: 'client-info' },
        h('span', { class: 'client-name', text: client.name || client.platform || '中控台' }),
        h('span', { class: 'client-sub', text: `${platformLabelOf(client.platform)} · ${client.lastSeenAt ? fmtRelative(client.lastSeenAt, serverNow()) : '在线'}` }),
      ),
      clientKey(client) === ctx.clientId ? badge('本机', 'info') : badge('在线', 'ok'),
    ))));
  }
  return card({
    title: '在线中控台',
    desc: '多端登录时实时同步',
    iconName: 'android',
    actions: [h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => ctx.navigate('settings') }, '详情')],
    children: body,
  });
}

function platformLabelOf(platform) {
  const map = { windows: 'Windows', android: 'Android', ios: 'iOS', macos: 'macOS', linux: 'Linux' };
  return map[String(platform || '').toLowerCase()] || '其他设备';
}

function speakerHintCard(state, runtime, ctx) {
  const speakers = state.speakers || [];
  const enabled = speakers.filter((s) => s.enabled !== false);
  const online = enabled.filter((s) => speakerStatus(runtime, s.id)?.online);
  const settings = state.settings || {};

  if (settings.dryRun) {
    return card({
      className: 'hint-card',
      children: [h('div', { class: 'hint-row' },
        h('span', { class: 'hint-icon warn' }, icon('moon', 22)),
        h('div', { class: 'hint-text' },
          h('strong', { text: '当前为模拟模式' }),
          h('p', { text: '打铃只会写入日志，不会真正发声。正式使用前请在「设置」中关闭模拟模式。' }),
        ),
      )],
    });
  }
  if (!speakers.length) {
    if (settings.localFallback) {
      const testBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, icon('speaker', 15), '测试本机出声');
      testBtn.addEventListener('click', async () => {
        const bell = findBell(state, 'builtin-test') || (state.bells || []).find((item) => item.kind === 'builtin');
        if (!bell) {
          toast('铃声库里没有可用的测试音', { type: 'warn' });
          return;
        }
        const res = await runAction(testBtn, () => api.play({ bellId: bell.id, targets: ['all'], name: '本机声卡测试' }));
        if (!res) return;
        if (res.state) applySnapshot(res, 'mutation');
        toastResults(res.results, { successText: '测试音已发送到本机声卡' });
      });
      return card({
        className: 'hint-card',
        children: [
          h('div', { class: 'hint-row' },
            h('span', { class: 'hint-icon ok' }, icon('desktop', 22)),
            h('div', { class: 'hint-text' },
              h('strong', { text: '没有音箱：到点用本机声卡播放' }),
              h('p', { text: '「本机声卡兜底」已开启，打铃会从服务器电脑的音频输出出声。请把音箱/功放接到电脑（耳机口 / HDMI / 蓝牙），并把系统音量调到合适位置。' }),
            ),
          ),
          h('div', { class: 'hint-actions' },
            testBtn,
            h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => ctx.navigate('speakers') }, icon('discover', 15), '去发现音箱'),
            h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => ctx.navigate('settings') }, icon('settings', 15), '去设置'),
          ),
          h('p', { class: 'muted small hint-footnote', text: '只用电脑打铃时：双击 tools\\autostart.bat 设开机自启，再运行 tools\\doctor.bat 体检电脑（睡眠 / 自启 / 声卡 / 日志）。' }),
        ],
      });
    }
    return card({
      className: 'hint-card',
      children: [
        emptyState({
          iconName: 'speaker',
          title: '还没有添加音箱',
          desc: '先发现局域网内的小爱音箱，或开启模拟模式先体验打铃流程。',
          compact: true,
        }),
        h('div', { class: 'hint-actions' },
          h('button', { class: 'btn btn-primary', type: 'button', onClick: () => ctx.navigate('speakers') }, icon('discover', 16), '去发现音箱'),
          h('button', {
            class: 'btn btn-ghost',
            type: 'button',
            onClick: async (event) => {
              const btn = event.currentTarget;
              const res = await runAction(btn, () => api.patchSettings({ dryRun: true }));
              if (!res) return;
              if (res.state) applySnapshot(res, 'mutation');
              toast('已开启模拟模式', { type: 'warn' });
            },
          }, icon('moon', 16), '开启模拟模式'),
        ),
      ],
    });
  }
  if (!online.length) {
    return card({
      className: 'hint-card',
      children: [h('div', { class: 'hint-row' },
        h('span', { class: 'hint-icon danger' }, icon('offline', 22)),
        h('div', { class: 'hint-text' },
          h('strong', { text: '音箱当前不在线' }),
          h('p', { text: `已添加 ${speakers.length} 个音箱，但暂无在线设备。请检查音箱电源、同一 WiFi，或重新发现。${settings.localFallback ? '（本机兜底已开启，到点会改用电脑声卡）' : ''}` }),
        ),
      ),
      h('div', { class: 'hint-actions' },
        h('button', { class: 'btn btn-primary btn-sm', type: 'button', onClick: () => ctx.navigate('speakers') }, '检查音箱'),
        h('button', {
          class: 'btn btn-ghost btn-sm',
          type: 'button',
          onClick: async (event) => {
            const btn = event.currentTarget;
            const res = await runAction(btn, () => api.patchSettings({ localFallback: true }));
            if (!res) return;
            if (res.state) applySnapshot(res, 'mutation');
            toast('已开启本机声卡兜底', { type: 'success' });
          },
        }, '开启本机兜底'),
      )],
    });
  }
  return card({
    title: '音箱状态',
    iconName: 'speaker',
    actions: [h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => ctx.navigate('speakers') }, '管理')],
    children: [h('div', { class: 'speaker-mini-list' }, enabled.map((speaker) => {
      const status = speakerStatus(runtime, speaker.id);
      return h('div', { class: 'speaker-mini' },
        h('span', { class: `status-dot ${status?.online ? 'online' : 'offline'}` }),
        h('span', { class: 'speaker-mini-name', text: speaker.name }),
        h('span', { class: 'speaker-mini-detail', text: status?.online ? (status.transport === 'PLAYING' ? '播放中' : '在线') : '离线' }),
      );
    }))],
  });
}
