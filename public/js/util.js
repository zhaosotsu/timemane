/**
 * TimeMane 前端通用工具集
 * 纯函数 + 轻量 DOM 构建，无第三方依赖。
 */

/** 创建元素：h('div', { class:'x', onClick: fn }, child...) */
export function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key === 'html') el.innerHTML = value;
      else if (key === 'text') el.textContent = String(value);
      else if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  appendChildren(el, children);
  return el;
}

/** 追加子节点（支持数组 / 文本 / Node / null） */
export function appendChildren(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === '') continue;
    if (Array.isArray(child)) appendChildren(el, child);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
  return el;
}

/** 创建 DocumentFragment */
export function frag(...children) {
  const f = document.createDocumentFragment();
  appendChildren(f, children);
  return f;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** HTML 转义（用于必须拼接 HTML 字符串的场景） */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

export function clear(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function show(node, visible = true) {
  if (node) node.hidden = !visible;
}

export function toggleClass(node, name, on) {
  if (node) node.classList.toggle(name, Boolean(on));
}

export const pad2 = (n) => String(n).padStart(2, '0');

export const WEEKDAY_CN = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
export const WEEKDAY_FULL_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/** 本地日期 -> YYYY-MM-DD */
export function dateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** YYYY-MM-DD -> 本地 Date（避免 new Date('YYYY-MM-DD') 的 UTC 偏移问题） */
export function parseDateKey(key) {
  const [y, m, d] = String(key || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

/** 'HH:MM' -> 当日分钟数；非法返回 null */
export function hmToMinutes(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function minutesToHM(total) {
  const min = ((Math.round(total) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
}

export function fmtHM(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtClock(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function fmtDateCN(date = new Date()) {
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${WEEKDAY_FULL_CN[date.getDay()]}`;
}

export function fmtDateShortCN(date = new Date()) {
  return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

/** ISO -> M/D HH:MM */
export function fmtShortDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** ISO -> HH:MM:SS */
export function fmtTimeOfDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 相对时间：刚刚 / 3 分钟前 / 2 小时后 */
export function fmtRelative(iso, now = Date.now()) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  const diff = now - t;
  const abs = Math.abs(diff);
  const future = diff < 0;
  let text;
  if (abs < 10000) return '刚刚';
  if (abs < 60000) text = `${Math.floor(abs / 1000)} 秒`;
  else if (abs < 3600000) text = `${Math.floor(abs / 60000)} 分钟`;
  else if (abs < 86400000) text = `${Math.floor(abs / 3600000)} 小时`;
  else text = `${Math.floor(abs / 86400000)} 天`;
  return future ? `${text}后` : `${text}前`;
}

/** 毫秒 -> 4.8 秒 / 1 分 12 秒 */
export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} 秒`;
  const min = Math.floor(total / 60);
  const sec = total % 60;
  if (min < 60) return sec ? `${min} 分 ${sec} 秒` : `${min} 分`;
  const hour = Math.floor(min / 60);
  const restMin = min % 60;
  return restMin ? `${hour} 小时 ${restMin} 分` : `${hour} 小时`;
}

/** 倒计时 00:12:34（负数返回 -00:00:03 形式） */
export function fmtCountdown(ms) {
  if (!Number.isFinite(ms)) return '--:--:--';
  const sign = ms < 0 ? '-' : '';
  const total = Math.max(0, Math.round(Math.abs(ms) / 1000));
  const hours = Math.floor(total / 3600);
  const min = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return `${sign}${pad2(hours)}:${pad2(min)}:${pad2(sec)}`;
}

export function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 防抖 */
export function debounce(fn, wait = 300) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

/** 随机 id（优先 crypto.randomUUID） */
export function uid(prefix = 'id') {
  const raw = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
    : Math.random().toString(36).slice(2, 12);
  return `${prefix}-${raw}`;
}

/** 星期数组 -> '周一至周五' / '每天' / '周六、周日' */
export function daysChipText(days) {
  if (!Array.isArray(days) || days.length === 0) return '每天';
  const list = [...new Set(days.map(Number))].sort((a, b) => a - b);
  const equal = (target) => list.length === target.length && list.every((v, i) => v === target[i]);
  if (equal([1, 2, 3, 4, 5, 6, 7])) return '每天';
  if (equal([1, 2, 3, 4, 5])) return '周一至周五';
  if (equal([6, 7])) return '周末';
  return list.map((d) => WEEKDAY_CN[d - 1] || `周${d}`).join('、');
}

/** ISO 星期：周一=1 … 周日=7 */
export function isoWeekday(date = new Date()) {
  const w = date.getDay();
  return w === 0 ? 7 : w;
}

export function todayISO(date = new Date()) {
  return dateKey(date);
}

export function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

export function startOfDay(date = new Date()) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** 日期 key 的相对称呼：今天 / 明天 / 昨天 / 12月18日 */
export function relativeDayLabel(key, now = new Date()) {
  if (!key) return '';
  const today = dateKey(now);
  if (key === today) return '今天';
  const tomorrow = dateKey(addDays(now, 1));
  if (key === tomorrow) return '明天';
  const yesterday = dateKey(addDays(now, -1));
  if (key === yesterday) return '昨天';
  const d = parseDateKey(key);
  if (!d) return key;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 安全的 localStorage 读写（隐私模式可能抛错） */
export function storageGet(key, fallback = null) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

export function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function storageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* 忽略 */
  }
}

/** 复制文本到剪贴板（带降级） */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 走降级 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
