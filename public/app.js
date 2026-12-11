/**
 * TimeMane 中控台入口
 * 负责：登录态 → 加载快照 → SSE 实时同步 → 路由与页面渲染 → 全局时钟/倒计时校准
 */

import { $, h, fmtClock, fmtDateCN, fmtCountdown, copyText, clamp } from './js/util.js';
import { icon } from './js/icons.js';
import { api, onUnauthorized, token } from './js/api.js';
import { applySnapshot, getState, getRuntime, serverNow, setAuth, setHealth, setSSEStatus, store, subscribe, loadCachedSnapshot } from './js/store.js';
import {
  initUI,
  openModal,
  runAction,
  toast,
  toastError,
} from './js/ui.js';
import { connectEvents } from './js/sse.js';
import { initTheme, onThemeChange, cycleTheme, getMode, resolveMode, modeLabel } from './js/theme.js';
import {
  getClientId,
  startPresence,
  stopPresence,
  detectPlatform,
} from './js/presence.js';
import { mountLogin } from './js/login.js';
import { currentAuditionBellId } from './js/audio.js';
import { runtimeClients, clientKey } from './js/model.js';
import { LOGO_MARK_SVG } from './js/logo-mark.js';

import * as dashboardPage from './js/pages/dashboard.js';
import * as schedulesPage from './js/pages/schedules.js';
import * as bellsPage from './js/pages/bells.js';
import * as talkPage from './js/pages/talk.js';
import * as speakersPage from './js/pages/speakers.js';
import * as calendarPage from './js/pages/calendar.js';
import * as logsPage from './js/pages/logs.js';
import * as settingsPage from './js/pages/settings.js';

/* ------------------------------------------------------------------ 常量 */
const NAV = [
  { id: 'dashboard', label: '总览', icon: 'dashboard', page: dashboardPage },
  { id: 'schedules', label: '作息表', icon: 'schedule', page: schedulesPage },
  { id: 'bells', label: '铃声库', icon: 'bell', page: bellsPage },
  { id: 'talk', label: '喊话', icon: 'mic', page: talkPage },
  { id: 'speakers', label: '音箱', icon: 'speaker', page: speakersPage },
  { id: 'calendar', label: '日历', icon: 'calendar', page: calendarPage },
  { id: 'logs', label: '日志', icon: 'logs', page: logsPage },
  { id: 'settings', label: '设置', icon: 'settings', page: settingsPage },
];
const PAGE_MAP = new Map(NAV.map((item) => [item.id, item]));
const APP_VERSION = '1.12.0';

const app = {
  clientId: '',
  platform: '',
  pageId: 'dashboard',
  events: null,
  presenceStop: null,
  loginCtl: null,
  tickTimer: null,
  reconnectTimer: null,
  onlineHandler: null,
  booted: false,
  rendering: false,
  enterTimer: null,
  bootTimer: null,
  unsub: null,
  volumePopOpen: false,
};

/* ------------------------------------------------------------------ 启动 */

/** 侧栏品牌标志（由 tools/gen-icons.py 生成的 SVG） */
function mountBrandMark() {
  const mark = document.querySelector('.brand-mark');
  if (mark && !mark.firstChild) mark.innerHTML = LOGO_MARK_SVG;
}

initUI();
initTheme();
mountBrandMark();
onThemeChange(() => {
  if (app.booted) renderTopbar();
});
registerServiceWorker();
bindGlobalEvents();

boot();

async function boot() {
  initUI();
  app.clientId = getClientId();
  app.platform = detectPlatform();
  showBoot('正在连接中控服务…');

  try {
    const auth = await api.auth();
    setAuth(Boolean(auth.pinEnabled), Boolean(token.get()));
    if (auth.pinEnabled && !token.get()) {
      showLogin({ pinEnabled: true });
      return;
    }
    await startApp();
  } catch (error) {
    // 服务器暂时不可达：若有本地缓存快照，以只读离线模式打开界面
    const cached = loadCachedSnapshot();
    if (cached) {
      await startApp({ offline: true, error });
    } else {
      showBootError(error);
    }
  }
}

/** 登录后（或免登录）启动主界面 */
async function startApp(options = {}) {
  hideBoot();
  $('#login-root').hidden = true;
  $('#shell').hidden = false;
  onUnauthorized(handleUnauthorized);

  if (options.offline) {
    const cached = loadCachedSnapshot();
    if (!cached) {
      showBootError(options.error || new Error('服务器不可达，且本机暂无离线数据'));
      return;
    }
    applySnapshot({ state: cached.state, runtime: cached.runtime }, 'initial');
    setSSEStatus('offline');
    initShell();
    toast('无法连接服务器，已进入离线模式（显示最近一次同步的数据）', { type: 'warn', timeout: 6000 });
    scheduleReconnect();
    return;
  }

  try {
    const snapshot = await api.state();
    applySnapshot(snapshot, 'initial');
    setAuth(Boolean(snapshot?.state?.settings?.pinEnabled), Boolean(token.get()));
  } catch (error) {
    const cached = loadCachedSnapshot();
    if (cached) {
      await startApp({ offline: true, error });
      return;
    }
    handleFatal(error);
    return;
  }

  initShell();

  app.events = connectEvents({
    clientId: app.clientId,
    onHello: () => {
      // hello 后重新拉一次快照，确保断线期间的数据不丢失
      api.state().then((snapshot) => applySnapshot(snapshot, 'reconnect')).catch(() => {});
    },
    onError: () => { /* 状态由 store.sseStatus 驱动界面 */ },
  });

  app.presenceStop = startPresence({ clientId: app.clientId, platform: app.platform });

  document.addEventListener('visibilitychange', onVisibilityResume);

  // 服务端健康信息（设置页展示）
  api.health().then((health) => setHealth(health)).catch(() => {});

  if (app.reconnectTimer) {
    clearInterval(app.reconnectTimer);
    app.reconnectTimer = null;
  }
  app.booted = true;
}

/** 构建导航、订阅状态、启动路由与时钟（在线/离线模式共用） */
function initShell() {
  app.booted = true;
  buildNav();
  if (!app.unsub) app.unsub = subscribe(() => renderAll());
  const hashPage = routeFromHash();
  if (hashPage) app.pageId = hashPage;
  renderAll();
  startTicker();
  window.removeEventListener('hashchange', onHashChange);
  window.addEventListener('hashchange', onHashChange);
}

function onVisibilityResume() {
  if (document.visibilityState !== 'visible') return;
  if (app.events) {
    api.state().then((snapshot) => applySnapshot(snapshot, 'reconnect')).catch(() => {});
  }
}

/** 离线模式下定时尝试重连服务器 */
function scheduleReconnect() {
  if (app.reconnectTimer) return;
  const attempt = async () => {
    try {
      const auth = await api.auth();
      setAuth(Boolean(auth.pinEnabled), Boolean(token.get()));
      if (app.reconnectTimer) {
        clearInterval(app.reconnectTimer);
        app.reconnectTimer = null;
      }
      stopApp();
      if (auth.pinEnabled && !token.get()) {
        showLogin({ pinEnabled: true, notice: '服务器已恢复，请重新登录' });
      } else {
        await startApp();
        toast('已重新连接服务器', { type: 'success' });
      }
    } catch {
      /* 仍不可达，稍后重试 */
    }
  };
  app.reconnectTimer = setInterval(attempt, 8000);
  if (!app.onlineHandler) {
    app.onlineHandler = attempt;
    window.addEventListener('online', app.onlineHandler);
  }
}

function stopApp() {
  if (app.events) {
    app.events.destroy();
    app.events = null;
  }
  if (app.presenceStop) {
    stopPresence();
    app.presenceStop = null;
  }
  if (app.reconnectTimer) {
    clearInterval(app.reconnectTimer);
    app.reconnectTimer = null;
  }
  if (app.onlineHandler) {
    window.removeEventListener('online', app.onlineHandler);
    app.onlineHandler = null;
  }
  document.removeEventListener('visibilitychange', onVisibilityResume);
  window.removeEventListener('hashchange', onHashChange);
  if (app.tickTimer) {
    clearInterval(app.tickTimer);
    app.tickTimer = null;
  }
  app.booted = false;
}

/* ---------------------------------------------------------------- 登录态 */

function showLogin({ pinEnabled = true, notice = '' } = {}) {
  stopApp();
  $('#shell').hidden = true;
  hideBoot();
  const loginRoot = $('#login-root');
  if (app.loginCtl) app.loginCtl.destroy();
  app.loginCtl = mountLogin(loginRoot, {
    pinEnabled,
    notice,
    onSuccess: async () => {
      if (app.loginCtl) {
        app.loginCtl.destroy();
        app.loginCtl = null;
      }
      await startApp();
    },
  });
}

function handleUnauthorized() {
  if (app.loginCtl) return;
  toast('登录状态已失效，请重新输入 PIN', { type: 'warn' });
  showLogin({ pinEnabled: true, notice: '登录已过期，请重新输入 PIN' });
}

function handleFatal(error) {
  const box = $('#boot-screen');
  box.hidden = false;
  box.innerHTML = '';
  box.append(
    h('div', { class: 'boot-error' },
      h('span', { class: 'boot-error-icon' }, icon('warn', 34)),
      h('h2', { text: '无法连接中控服务' }),
      h('p', { text: error?.message || '请确认服务器已启动，并与本机处于同一局域网。' }),
      h('button', {
        class: 'btn btn-primary',
        type: 'button',
        onClick: () => {
          box.hidden = true;
          boot();
        },
      }, '重新连接'),
    ),
  );
}

/* ------------------------------------------------------------------ 框架 */

function buildNav() {
  const navList = $('#nav-list');
  const tabbar = $('#tabbar');
  navList.innerHTML = '';
  tabbar.innerHTML = '';
  NAV.forEach((item) => {
    navList.appendChild(h('a', {
      class: 'nav-item',
      href: `#/${item.id}`,
      dataset: { navId: item.id },
      onClick: () => { /* hashchange 处理 */ },
    }, icon(item.icon, 19), h('span', { class: 'nav-label', text: item.label })));
    tabbar.appendChild(h('a', {
      class: 'tab-item',
      href: `#/${item.id}`,
      dataset: { tabId: item.id },
    }, icon(item.icon, 21), h('span', { class: 'tab-label', text: item.label })));
  });
}

function setActiveNav(pageId) {
  document.querySelectorAll('[data-nav-id]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.navId === pageId);
  });
  document.querySelectorAll('[data-tab-id]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.tabId === pageId);
  });
}

function routeFromHash() {
  const match = /^#\/([a-z0-9-]+)/i.exec(location.hash || '');
  if (!match) return '';
  return PAGE_MAP.has(match[1]) ? match[1] : '';
}

function onHashChange() {
  const next = routeFromHash() || 'dashboard';
  app.volumePopOpen = false;
  if (next === app.pageId) return;
  app.pageId = next;
  setActiveNav(next);
  document.title = `${PAGE_MAP.get(next).label} · TimeMane 校园铃声中控台`;
  renderPage({ animate: true });
}

function renderAll() {
  if (!app.booted) return;
  renderTopbar();
  // 正在编辑输入框时不重建页面，避免丢失焦点与未提交内容
  const editing = isEditingInView();
  const reason = store.reason;
  if (!editing || reason === 'initial') renderPage();
  updateLive();
  syncAuditionButtons();
}

const ctx = {
  get clientId() {
    return app.clientId;
  },
  get platform() {
    return app.platform;
  },
  navigate(pageId) {
    if (!PAGE_MAP.has(pageId)) return;
    if (app.pageId === pageId) {
      renderPage();
      return;
    }
    location.hash = `#/${pageId}`;
  },
  rerender() {
    if (!app.booted) return;
    renderTopbar();
    renderPage();
    updateLive();
  },
  reconnectEvents() {
    if (app.events) app.events.reconnect();
    if (app.presenceStop) {
      stopPresence();
      app.presenceStop = startPresence({ clientId: app.clientId, platform: app.platform });
    }
    api.state().then((snapshot) => applySnapshot(snapshot, 'reconnect')).catch(() => {});
  },
};

function renderPage({ animate = false } = {}) {
  if (!PAGE_MAP.has(app.pageId)) app.pageId = 'dashboard';
  const page = PAGE_MAP.get(app.pageId).page;
  const view = $('#view');
  if (!view || typeof page.render !== 'function') return;
  const scrollY = window.scrollY;
  const mainEl = document.querySelector('.main');
  const mainScroll = mainEl ? mainEl.scrollTop : 0;
  view.innerHTML = '';
  try {
    page.render(view, ctx);
  } catch (error) {
    console.error('[TimeMane] 页面渲染失败', error);
    view.innerHTML = '';
    view.appendChild(h('div', { class: 'card' },
      h('p', { text: '页面渲染出现问题，请刷新后重试。' }),
      h('button', {
        class: 'btn btn-primary',
        type: 'button',
        onClick: () => location.reload(),
      }, '刷新页面'),
    ));
  }
  setActiveNav(app.pageId);
  document.title = `${PAGE_MAP.get(app.pageId).label} · TimeMane 校园铃声中控台`;
  syncAuditionButtons();
  if (animate) playViewEnter(view);
  // 恢复滚动位置
  requestAnimationFrame(() => {
    window.scrollTo(0, scrollY);
    if (mainEl) mainEl.scrollTop = mainScroll;
  });
  updateLive();
}

/** 切页入场动画：内容卡片依次浮入（尊重「减少动画」系统设置） */
function playViewEnter(view) {
  try {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  } catch {
    /* 老浏览器忽略 */
  }
  view.classList.remove('is-entering');
  // 读取一次布局，确保快速来回切页时动画也能重播
  void view.offsetWidth;
  view.classList.add('is-entering');
  if (app.enterTimer) clearTimeout(app.enterTimer);
  app.enterTimer = setTimeout(() => {
    view.classList.remove('is-entering');
    app.enterTimer = null;
  }, 700);
}

function isEditingInView() {
  const active = document.activeElement;
  if (!active) return false;
  const view = $('#view');
  if (!view || !view.contains(active)) return false;
  return ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName);
}

/* ------------------------------------------------------------------ 顶栏 */

function renderTopbar() {
  const state = getState();
  if (!state) return;
  const runtime = getRuntime();
  const settings = state.settings || {};
  const server = runtime?.server || {};
  const clients = runtimeClients(runtime);
  const now = new Date(serverNow());

  const topbar = $('#topbar');
  if (!topbar) return;
  topbar.innerHTML = '';

  const schoolName = settings.schoolName || 'TimeMane 中控台';
  const consoleName = settings.consoleName || '总控台';

  const editBtn = h('button', {
    class: 'icon-btn topbar-edit',
    type: 'button',
    title: '修改学校名称',
    'aria-label': '修改学校名称',
    onClick: openSchoolDialog,
  }, icon('edit', 15));

  const lanUrl = server.lanIp ? `http://${server.lanIp}:${server.port || 8787}` : location.origin;
  const lanBtn = h('button', {
    class: 'lan-pill',
    type: 'button',
    title: '复制局域网地址，供手机访问',
    onClick: async () => {
      const ok = await copyText(lanUrl);
      toast(ok ? `已复制：${lanUrl}` : lanUrl, { type: ok ? 'success' : 'info' });
    },
  }, icon('wifi', 15), h('span', { text: lanUrl.replace(/^http:\/\//, '') }));

  const sseStatus = store.sseStatus;
  const syncLabel = sseStatus === 'online' ? '实时同步' : sseStatus === 'connecting' ? '同步中…' : '离线';
  const syncChip = h('span', { class: `sync-chip sync-${sseStatus}` },
    sseStatus === 'connecting' ? h('span', { class: 'spinner tiny' }) : icon(sseStatus === 'online' ? 'sync' : 'offline', 14),
    h('span', { text: syncLabel }),
  );
  const themeMode = getMode();
  const themeBtn = h('button', {
    class: 'icon-btn theme-toggle',
    type: 'button',
    title: `外观：${modeLabel(themeMode)}（点击切换）`,
    'aria-label': `外观：${modeLabel(themeMode)}，点击切换`,
    onClick: () => {
      const next = cycleTheme();
      toast(`外观已切换为${modeLabel(next)}`, { type: 'success', timeout: 1800 });
      renderTopbar();
    },
  }, icon(resolveMode(themeMode) === 'light' ? 'sun' : 'moon', 17));

  const volumeValue = Number.isFinite(settings.defaultVolume) ? settings.defaultVolume : 60;
  const volumeBtn = h('button', {
    class: `icon-btn volume-toggle${app.volumePopOpen ? ' is-open' : ''}`.trim(),
    type: 'button',
    title: `音量 ${volumeValue}%（点击快速调节）`,
    'aria-label': `音量 ${volumeValue}%，点击快速调节`,
    'aria-expanded': app.volumePopOpen ? 'true' : 'false',
    onClick: () => {
      app.volumePopOpen = !app.volumePopOpen;
      renderTopbar();
    },
  },
  icon(settings.muteAll === true || volumeValue === 0 ? 'volumeOff' : 'volume', 17),
  h('span', { class: 'volume-toggle-text', text: settings.muteAll === true ? '静音' : `${volumeValue}%` }));
  const volumeWrap = h('div', { class: 'volume-pop' },
    volumeBtn,
    app.volumePopOpen ? buildVolumePanel(state) : null,
  );
  const retryBtn = sseStatus === 'offline'
    ? h('button', { class: 'btn btn-ghost btn-sm topbar-retry', type: 'button', onClick: retryConnect }, icon('refresh', 15), '重连')
    : null;

  const badges = h('div', { class: 'topbar-badges' },
    settings.dryRun ? h('span', { class: 'badge badge-warn' }, icon('moon', 13), '模拟模式') : null,
    settings.muteAll ? h('span', { class: 'badge badge-danger' }, icon('mute', 13), '全局静音') : null,
    h('span', { class: `badge badge-neutral client-badge`, title: '在线中控台设备数' }, icon('android', 13), `${clients.length} 台`),
  );

  topbar.append(
    h('div', { class: 'topbar-title' },
      h('div', { class: 'topbar-school' },
        h('h1', {
          class: 'school-name',
          title: '点击修改学校名称',
          role: 'button',
          tabindex: '0',
          onClick: openSchoolDialog,
          onKeydown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              openSchoolDialog();
            }
          },
        }, schoolName),
        editBtn,
      ),
      h('div', { class: 'topbar-sub' },
        h('span', { dataset: { topbarDate: '' }, text: fmtDateCN(now) }),
        h('span', { class: 'dot-sep' }),
        h('span', { text: consoleName }),
      ),
    ),
    h('div', { class: 'topbar-meta' },
      badges,
      h('div', { class: 'topbar-right' },
        volumeWrap,
        themeBtn,
        retryBtn,
        lanBtn,
        syncChip,
      ),
    ),
  );

  // 在线设备头像（点击进入设置查看详情）
  if (clients.length) {
    const chips = h('div', { class: 'client-chips', title: '在线中控台' }, clients.slice(0, 4).map((client) => h('span', {
      class: 'client-chip',
      title: `${client.name || client.platform || '中控台'}${clientKey(client) === app.clientId ? '（本机）' : ''}`,
    }, icon(platformIcon(client.platform), 14))));
    topbar.querySelector('.topbar-right')?.appendChild(chips);
  }

  // 侧边栏底部状态（桌面端）
  const sideStatus = document.getElementById('side-status');
  if (sideStatus) {
    sideStatus.innerHTML = '';
    sideStatus.append(
      icon(sseStatus === 'online' ? 'sync' : sseStatus === 'connecting' ? 'refresh' : 'offline', 14),
      h('span', { text: `${syncLabel} · v${server.version || APP_VERSION}` }),
    );
    sideStatus.classList.toggle('is-offline', sseStatus !== 'online');
  }
}

/* ------------------------------------------------------------ 音量快捷面板 */

function applyGlobalVolume(volume) {
  const value = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
  runAction(null, async () => {
    const res = await api.setVolume(value);
    if (res?.state) applySnapshot(res, 'mutation');
    else renderTopbar();
    toast(`全局音量已设为 ${value}%`, { type: 'success', timeout: 1600 });
  });
}

function applyGlobalMute(muted) {
  runAction(null, async () => {
    const res = await api.patchSettings({ muteAll: Boolean(muted) });
    if (res?.state) applySnapshot(res, 'mutation');
    else renderTopbar();
    toast(muted ? '已开启全局静音' : '已关闭全局静音', { type: muted ? 'warn' : 'success', timeout: 1800 });
  });
}

function applySpeakerVolume(speaker, volume) {
  const value = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
  runAction(null, async () => {
    const res = await api.speakerVolume(speaker.id, value);
    if (res?.state) applySnapshot(res, 'mutation');
    else renderTopbar();
    toast(`「${speaker.name}」音量已设为 ${value}%`, { type: 'success', timeout: 1600 });
  });
}

/** 顶栏音量浮层：全局音量 + 快捷档位 + 各音箱音量 */
function buildVolumePanel(state) {
  const settings = state.settings || {};
  const speakers = (state.speakers || []).filter((speaker) => speaker.enabled !== false);
  const muted = settings.muteAll === true;
  const value = Number.isFinite(settings.defaultVolume) ? settings.defaultVolume : 60;

  const label = h('span', { class: 'range-value', text: `${value}%` });
  const slider = h('input', {
    type: 'range',
    class: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(value),
    'aria-label': '全局音量',
    onInput: (event) => { label.textContent = `${event.target.value}%`; },
    onChange: (event) => applyGlobalVolume(event.target.value),
  });

  const chips = [0, 30, 60, 80, 100].map((item) => h('button', {
    class: `quick-chip${item === value && !muted ? ' is-active' : ''}`.trim(),
    type: 'button',
    onClick: () => applyGlobalVolume(item),
  }, item === 0 ? '静音' : `${item}%`));

  const muteBtn = h('button', {
    class: `quick-chip volume-mute${muted ? ' is-active' : ''}`.trim(),
    type: 'button',
    title: muted ? '取消全局静音' : '全局静音：到点不发声，但仍会记录日志',
    onClick: () => applyGlobalMute(!muted),
  }, icon(muted ? 'volume' : 'mute', 14), h('span', { text: muted ? '取消静音' : '静音' }));

  const speakerNodes = [];
  if (speakers.length) {
    speakerNodes.push(h('div', { class: 'volume-sub-title' }, icon('speaker', 13), h('span', { text: '各音箱音量' })));
    for (const speaker of speakers) {
      const speakerValue = Number.isFinite(speaker.volume) ? speaker.volume : value;
      const speakerLabel = h('span', { class: 'range-value', text: `${speakerValue}%` });
      const speakerSlider = h('input', {
        type: 'range',
        class: 'range',
        min: '0',
        max: '100',
        step: '1',
        value: String(speakerValue),
        'aria-label': `${speaker.name} 音量`,
        onInput: (event) => { speakerLabel.textContent = `${event.target.value}%`; },
        onChange: (event) => applySpeakerVolume(speaker, event.target.value),
      });
      speakerNodes.push(h('div', { class: 'volume-speaker-row' },
        h('span', { class: 'volume-speaker-name', title: speaker.name, text: speaker.name }),
        speakerSlider,
        speakerLabel,
      ));
    }
  }

  const ttsEnabled = settings.xiaomiTts?.enabled === true;
  const note = ttsEnabled
    ? h('p', { class: 'volume-note' }, icon('speaker', 13), h('span', { text: '小爱语音播报也按此音量发声；日程单独设了音量的以日程为准。' }))
    : h('p', { class: 'volume-note' }, icon('info', 13), h('span', { text: '日程单独设置音量时，以日程为准。' }));

  return h('div', { class: 'volume-pop-panel', role: 'group', 'aria-label': '音量快捷调节' },
    h('div', { class: 'volume-pop-head' },
      h('span', { class: 'volume-pop-title' }, icon('volume', 15), h('span', { text: '全局音量' })),
      muteBtn,
    ),
    h('div', { class: 'volume-control volume-pop-slider' }, slider, label),
    h('div', { class: 'volume-chips' }, chips),
    muted ? h('p', { class: 'volume-muted-tip' }, icon('mute', 13), h('span', { text: '全局静音中：到点不发声，但会记录日志。' })) : null,
    speakerNodes.length ? h('div', { class: 'volume-speakers' }, speakerNodes) : null,
    note,
  );
}

/** 手动重连（离线模式下顶栏「重连」按钮） */
async function retryConnect() {
  try {
    const auth = await api.auth();
    setAuth(Boolean(auth.pinEnabled), Boolean(token.get()));
    stopApp();
    if (auth.pinEnabled && !token.get()) {
      showLogin({ pinEnabled: true, notice: '服务器已恢复，请重新登录' });
    } else {
      await startApp();
      toast('已重新连接服务器', { type: 'success' });
    }
  } catch (error) {
    toastError(error);
  }
}

function openSchoolDialog() {  const state = getState();
  if (!state) return;
  const input = h('input', {
    class: 'input',
    type: 'text',
    maxlength: '30',
    value: state.settings?.schoolName || '',
    placeholder: '请输入学校名称',
  });
  const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '保存');
  const modal = openModal({
    title: '修改学校名称',
    subtitle: '会显示在所有中控台顶部',
    size: 'sm',
    content: h('div', { class: 'form-grid' }, input),
    footer: h('div', { class: 'modal-actions' }, cancelBtn, saveBtn),
  });
  cancelBtn.addEventListener('click', () => modal.close());
  const save = async () => {
    const schoolName = input.value.trim();
    if (!schoolName) {
      toast('学校名称不能为空', { type: 'warn' });
      input.focus();
      return;
    }
    saveBtn.disabled = true;
    try {
      const res = await api.patchSettings({ schoolName });
      if (res && res.state) applySnapshot(res, 'mutation');
      toast('学校名称已更新', { type: 'success' });
      modal.close();
    } catch (error) {
      toastError(error);
    } finally {
      saveBtn.disabled = false;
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

/* ------------------------------------------------------- 实时时钟 / 倒计时 */

function startTicker() {
  if (app.tickTimer) clearInterval(app.tickTimer);
  app.tickTimer = setInterval(updateLive, 500);
  updateLive();
}

function updateLive() {
  const now = serverNow();
  document.querySelectorAll('[data-clock]').forEach((el) => {
    el.textContent = fmtClock(now);
  });
  document.querySelectorAll('[data-today-label]').forEach((el) => {
    el.textContent = fmtDateCN(new Date(now));
  });
  document.querySelectorAll('[data-topbar-date]').forEach((el) => {
    el.textContent = fmtDateCN(new Date(now));
  });
  document.querySelectorAll('[data-server-clock]').forEach((el) => {
    el.textContent = fmtClock(now);
  });

  // 下一条铃声倒计时
  document.querySelectorAll('[data-countdown-at]').forEach((el) => {
    const at = Number(el.dataset.countdownAt);
    if (!Number.isFinite(at)) return;
    const diff = at - now;
    el.textContent = fmtCountdown(diff);
    el.classList.toggle('is-urgent', diff >= 0 && diff < 60 * 1000);
    el.classList.toggle('is-past', diff < 0);
  });

  // 播放中进度条
  document.querySelectorAll('.playing-card').forEach((card) => {
    const start = Number(card.dataset.playingStart);
    const end = Number(card.dataset.playingEnd);
    const bar = card.querySelector('[data-playing-bar]');
    const left = card.querySelector('[data-playing-left]');
    if (Number.isFinite(end)) {
      if (left) left.textContent = fmtCountdown(end - now);
      if (bar && Number.isFinite(start) && end > start) {
        const percent = clamp(((now - start) / (end - start)) * 100, 0, 100);
        bar.style.width = `${percent}%`;
      }
    }
  });
}

/* ------------------------------------------------------------ 试听按钮同步 */

function syncAuditionButtons() {
  const activeBellId = currentAuditionBellId();
  document.querySelectorAll('[data-audition-bell]').forEach((btn) => {
    const playing = activeBellId && btn.dataset.auditionBell === activeBellId;
    btn.classList.toggle('btn-warn', Boolean(playing));
    btn.classList.toggle('btn-ghost', !playing);
    const label = playing ? '停止试听' : '本机试听';
    btn.innerHTML = '';
    btn.append(icon(playing ? 'stop' : 'volume', 15), h('span', { text: label }));
  });
}

/* ------------------------------------------------------------------ 其他 */

function platformIcon(platform) {
  const map = { windows: 'windows', android: 'android', ios: 'phone', macos: 'desktop', linux: 'server' };
  return map[String(platform || '').toLowerCase()] || 'desktop';
}

function showBoot(text) {
  const box = $('#boot-screen');
  if (!box) return;
  if (app.bootTimer) {
    clearTimeout(app.bootTimer);
    app.bootTimer = null;
  }
  box.classList.remove('is-leaving');
  box.hidden = false;
  const tip = box.querySelector('.boot-tip');
  if (tip) tip.textContent = text;
}

function showBootError(error) {
  const box = $('#boot-screen');
  if (!box) return;
  if (app.bootTimer) {
    clearTimeout(app.bootTimer);
    app.bootTimer = null;
  }
  box.classList.remove('is-leaving');
  box.hidden = false;
  box.innerHTML = '';
  const retry = h('button', {
    class: 'btn btn-primary',
    type: 'button',
    onClick: () => {
      box.hidden = true;
      boot();
    },
  }, icon('refresh', 16), '重新连接');
  box.append(h('div', { class: 'boot-error' },
    h('span', { class: 'boot-error-icon' }, icon('offline', 34)),
    h('h2', { text: '无法连接中控服务' }),
    h('p', { text: error?.message || '请确认服务器已启动，并与本机处于同一局域网。' }),
    h('p', { class: 'muted small', text: '如服务器刚启动，请稍等几秒后重试。' }),
    retry,
  ));
}

function hideBoot() {
  const box = $('#boot-screen');
  if (!box || box.hidden) return;
  if (app.bootTimer) clearTimeout(app.bootTimer);
  box.classList.add('is-leaving');
  app.bootTimer = setTimeout(() => {
    box.hidden = true;
    box.classList.remove('is-leaving');
    app.bootTimer = null;
  }, 230);
}

function bindGlobalEvents() {
  document.addEventListener('tm-audio', () => syncAuditionButtons());
  document.addEventListener('tm-audio-error', (event) => {
    const name = event?.detail?.name;
    toastError(new Error(name ? `无法试听「${name}」，请检查音频文件` : '无法试听该音频'));
  });

  // 顶栏音量浮层：点击面板外部或按 Esc 关闭
  document.addEventListener('click', (event) => {
    if (!app.volumePopOpen) return;
    const target = event.target;
    if (target instanceof Element && target.closest('.volume-pop')) return;
    app.volumePopOpen = false;
    renderTopbar();
  });
  document.addEventListener('keydown', (event) => {
    if (app.volumePopOpen && event.key === 'Escape') {
      app.volumePopOpen = false;
      renderTopbar();
    }
  });
}

/* -------------------------------------------------------------- PWA 注册 */

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then((registration) => {
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            worker.postMessage({ type: 'SKIP_WAITING' });
          }
        });
      });
    }).catch(() => {
      /* PWA 离线缓存不可用时不影响主流程 */
    });
  });
}
