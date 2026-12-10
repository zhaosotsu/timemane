/**
 * 日志页
 * 倒序展示、类型/结果色标、筛选、清空
 */

import { h, fmtTimeOfDay, fmtShortDateTime, WEEKDAY_CN } from '../util.js';
import { icon } from '../icons.js';
import { api } from '../api.js';
import { getState, applySnapshot } from '../store.js';
import { speakerLabel } from '../model.js';
import {
  badge,
  card,
  confirmDialog,
  emptyState,
  pageHead,
  runAction,
  toast,
} from '../ui.js';

export const id = 'logs';
export const title = '日志';

const filters = [
  { id: 'all', label: '全部', iconName: 'logs' },
  { id: 'play', label: '打铃', iconName: 'bell' },
  { id: 'error', label: '错误', iconName: 'warn' },
  { id: 'system', label: '系统', iconName: 'settings' },
  { id: 'login', label: '登录', iconName: 'lock' },
];

const TYPE_META = {
  play: { label: '打铃', tone: 'info', icon: 'bell' },
  stop: { label: '停止', tone: 'warn', icon: 'stop' },
  volume: { label: '音量', tone: 'neutral', icon: 'volume' },
  discover: { label: '发现', tone: 'info', icon: 'discover' },
  system: { label: '系统', tone: 'neutral', icon: 'settings' },
  error: { label: '错误', tone: 'danger', icon: 'warn' },
  login: { label: '登录', tone: 'warn', icon: 'lock' },
};

const RESULT_META = {
  ok: { label: '成功', tone: 'ok' },
  fail: { label: '失败', tone: 'danger' },
  skip: { label: '跳过', tone: 'warn' },
  warn: { label: '警告', tone: 'warn' },
};

const filterState = { id: 'all' };

export function render(view, ctx) {
  const state = getState();
  view.innerHTML = '';
  if (!state) return;

  const allLogs = Array.isArray(state.logs) ? state.logs.slice() : [];
  // 服务端已按倒序保存；保险起见再按时间倒序一次
  allLogs.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const logs = allLogs.filter(matchesFilter);

  const clearBtn = h('button', { class: 'btn btn-danger btn-sm', type: 'button' }, icon('trash', 15), '清空日志');
  clearBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空全部日志',
      message: `确定清空 ${allLogs.length} 条日志吗？`,
      detail: '日志用于排查打铃问题，建议先导出备份。清空后不可恢复。',
      confirmText: '清空',
    });
    if (!ok) return;
    const res = await runAction(clearBtn, () => api.clearLogs());
    if (!res) return;
    if (res.state) applySnapshot(res, 'mutation');
    toast('日志已清空', { type: 'success' });
  });

  view.append(
    pageHead({
      title: '日志',
      desc: '记录每次打铃、发现、设置变更与异常，最新记录在最前',
      actions: [clearBtn],
    }),
    h('div', { class: 'filter-bar', role: 'group', 'aria-label': '日志筛选' },
      filters.map((filter) => {
        const count = filter.id === 'all' ? allLogs.length : allLogs.filter((log) => matchesFilter(log, filter.id)).length;
        const btn = h('button', {
          type: 'button',
          class: `filter-chip ${filterState.id === filter.id ? 'is-active' : ''}`,
          'aria-pressed': filterState.id === filter.id ? 'true' : 'false',
          onClick: () => {
            filterState.id = filter.id;
            ctx.rerender();
          },
        }, icon(filter.iconName, 15), h('span', { text: filter.label }), h('span', { class: 'filter-count', text: String(count) }));
        return btn;
      }),
      h('span', { class: 'toolbar-spacer' }),
      h('span', { class: 'muted small', text: `最近 ${allLogs.length} 条（服务端最多保留 500 条）` }),
    ),
    card({
      className: 'logs-card',
      children: logs.length
        ? [h('div', { class: 'log-list' }, logs.map((log) => logRow(log, state)))]
        : [emptyState({
          iconName: 'logs',
          title: allLogs.length ? '当前筛选下没有日志' : '暂无日志',
          desc: allLogs.length ? '切换筛选条件查看其他类型日志。' : '打铃、修改设置后会自动记录。',
          compact: true,
          actionLabel: allLogs.length ? '显示全部' : '',
          onAction: allLogs.length ? () => { filterState.id = 'all'; ctx.rerender(); } : null,
        })],
    }),
  );
}

function matchesFilter(log, forceId = null) {
  const idValue = forceId || filterState.id;
  if (idValue === 'all') return true;
  if (idValue === 'play') return ['play', 'stop', 'volume'].includes(log.type);
  if (idValue === 'error') return log.level === 'error' || log.result === 'fail' || log.type === 'error';
  if (idValue === 'system') return ['system', 'discover'].includes(log.type);
  if (idValue === 'login') return log.type === 'login';
  return true;
}

function logRow(log, state) {
  const typeMeta = TYPE_META[log.type] || { label: log.type || '记录', tone: 'neutral', icon: 'logs' };
  const resultMeta = RESULT_META[log.result] || null;
  const at = new Date(log.at);
  const validDate = !Number.isNaN(at.getTime());
  const speakers = Array.isArray(log.speakerIds) && log.speakerIds.length
    ? log.speakerIds.map((id) => speakerLabel(state, id)).join('、')
    : '';

  return h('div', { class: `log-row level-${log.level || 'info'} result-${log.result || 'none'}` },
    h('div', { class: 'log-time' },
      h('span', { class: 'log-time-main', text: validDate ? fmtTimeOfDay(log.at) : '--:--:--' }),
      h('span', { class: 'log-date', text: validDate ? `${at.getMonth() + 1}/${at.getDate()} ${WEEKDAY_CN[((at.getDay() + 6) % 7)]}` : '' }),
    ),
    h('div', { class: 'log-type' }, badge(typeMeta.label, typeMeta.tone, typeMeta.icon)),
    h('div', { class: 'log-main' },
      h('div', { class: 'log-title-row' },
        h('span', { class: 'log-title', text: log.title || '（无标题）' }),
        resultMeta ? badge(resultMeta.label, resultMeta.tone) : null,
        log.source ? h('span', { class: 'log-source', text: sourceLabel(log.source) }) : null,
      ),
      h('div', { class: 'log-detail', text: log.detail || '' }),
      speakers ? h('div', { class: 'log-speakers' }, icon('speaker', 13), h('span', { text: speakers })) : null,
    ),
  );
}

function sourceLabel(source) {
  const map = {
    schedule: '定时',
    manual: '手动',
    test: '测试',
    discover: '发现',
    system: '系统',
    calendar: '日历',
  };
  return map[source] || source;
}
