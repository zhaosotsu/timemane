/**
 * 外观主题：浅色 / 深色 / 跟随系统
 *
 * - 选择保存在 localStorage（仅当前设备生效，手机和电脑可以各自设置）
 * - index.html <head> 里的内联脚本会先应用一次，避免首屏闪色
 * - 切换时优先使用 View Transitions 做全局淡入淡出，浏览器不支持则瞬时切换
 */
const STORAGE_KEY = 'timemane-theme';
const MODES = ['light', 'dark', 'auto'];
const LABELS = { light: '浅色', dark: '深色', auto: '跟随系统' };
const THEME_COLORS = { light: '#edf2fa', dark: '#0b1424' };

const listeners = new Set();

function readMode() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (MODES.includes(raw)) return raw;
  } catch {
    /* 隐私模式/存储被禁用时回退默认浅色 */
  }
  return 'light';
}

function writeMode(mode) {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* 忽略存储失败 */
  }
}

function systemPrefersLight() {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches;
  } catch {
    return false;
  }
}

/** 把「模式」解析成实际生效的主题 */
export function resolveMode(mode) {
  if (mode === 'auto') return systemPrefersLight() ? 'light' : 'dark';
  return mode === 'dark' ? 'dark' : 'light';
}

/** 当前保存的模式（light / dark / auto） */
export function getMode() {
  return readMode();
}

/** 当前实际生效的主题（light / dark） */
export function getResolvedTheme() {
  return resolveMode(readMode());
}

/** 中文标签 */
export function modeLabel(mode = readMode()) {
  return LABELS[mode] || LABELS.light;
}

function applyDom(mode) {
  const resolved = resolveMode(mode);
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeMode = mode;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[resolved] || THEME_COLORS.light);
  for (const listener of listeners) {
    try {
      listener(resolved, mode);
    } catch {
      /* 单个监听器失败不影响主题 */
    }
  }
  return resolved;
}

function canAnimate() {
  if (typeof document.startViewTransition !== 'function') return false;
  try {
    return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return true;
  }
}

/**
 * 应用主题并持久化
 * @param {'light'|'dark'|'auto'} mode
 * @param {{animate?:boolean}} [options]
 * @returns {'light'|'dark'} 实际生效的主题
 */
export function applyTheme(mode, { animate = true } = {}) {
  const next = MODES.includes(mode) ? mode : 'light';
  writeMode(next);
  if (!animate || !canAnimate()) {
    applyDom(next);
    return resolveMode(next);
  }
  try {
    document.startViewTransition(() => applyDom(next));
  } catch {
    applyDom(next);
  }
  return resolveMode(next);
}

/** 浅色 → 深色 → 跟随系统 循环切换 */
export function cycleTheme() {
  const index = MODES.indexOf(readMode());
  const next = MODES[(index + 1) % MODES.length] || 'light';
  applyTheme(next);
  return next;
}

/** 主题变化监听（返回取消函数） */
export function onThemeChange(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 启动时调用：应用已保存的主题，并跟随系统/跨标签页变化 */
export function initTheme() {
  applyDom(readMode());
  try {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (readMode() === 'auto') applyDom('auto');
    });
  } catch {
    /* 老浏览器忽略 */
  }
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) applyDom(readMode());
  });
}
