/**
 * 内联 SVG 图标库（24×24，stroke=currentColor）
 * 全部图标均为本地手写路径，无外部图标库 / 字体。
 */

const PATHS = {
  // 导航
  dashboard: '<path d="M3.4 16.8a9 9 0 1 1 17.2 0"/><path d="M12 13.6 16 9"/><circle cx="12" cy="14" r="1.6" fill="currentColor" stroke="none"/>',
  schedule: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.6" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="4.6" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="4.6" cy="18" r="1.1" fill="currentColor" stroke="none"/>',
  bell: '<path d="M18 9.2a6 6 0 1 0-12 0c0 4.6-2 5.8-2 5.8h16s-2-1.2-2-5.8"/><path d="M10.4 19.8a1.9 1.9 0 0 0 3.2 0"/>',
  speaker: '<rect x="6" y="2.8" width="12" height="18.4" rx="2.4"/><circle cx="12" cy="14.4" r="3.1"/><circle cx="12" cy="7" r="1.2" fill="currentColor" stroke="none"/>',
  calendar: '<rect x="3.4" y="5" width="17.2" height="15.6" rx="2.2"/><path d="M8.4 2.8v4M15.6 2.8v4M3.4 10h17.2"/>',
  logs: '<path d="M13.8 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.2z"/><path d="M13.8 3v5.2H19"/><path d="M9 13h6M9 17h4"/>',
  settings: '<circle cx="12" cy="12" r="3.1"/><path d="M12 2.8v2.3M12 18.9v2.3M4.6 4.6l1.7 1.7M17.7 17.7l1.7 1.7M2.8 12h2.3M18.9 12h2.3M4.6 19.4l1.7-1.7M17.7 6.3l1.7-1.7"/>',

  // 操作
  play: '<path d="M8 5.6 18.6 12 8 18.4z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  upload: '<path d="M12 16.2V4.4"/><path d="M7.4 9 12 4.4 16.6 9"/><path d="M4 16.4v1.8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1.8"/>',
  download: '<path d="M12 4.4v11.8"/><path d="M7.4 11.6 12 16.2l4.6-4.6"/><path d="M4 16.4v1.8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1.8"/>',
  trash: '<path d="M4 7h16"/><path d="M9.4 7V4.8h5.2V7"/><path d="M6.4 7l.9 12.4a1.8 1.8 0 0 0 1.8 1.6h5.8a1.8 1.8 0 0 0 1.8-1.6L18.6 7"/><path d="M10.2 11v5.6M13.8 11v5.6"/>',
  edit: '<path d="M4 20h4.2L19.4 8.8a2 2 0 0 0 0-2.8l-1.4-1.4a2 2 0 0 0-2.8 0L4 15.8z"/><path d="M13.6 5.6l4.8 4.8"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4.2V9.4h-5.2"/>',
  search: '<circle cx="10.8" cy="10.8" r="6.2"/><path d="M15.4 15.4 20.4 20.4"/>',
  discover: '<circle cx="12" cy="12" r="8.8"/><circle cx="12" cy="12" r="4.6"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/><path d="M12 3.2v2.4M12 18.4v2.4M3.2 12h2.4M18.4 12h2.4"/>',
  check: '<path d="M5 12.6 9.6 17.2 19 7.8"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  chevronLeft: '<path d="M14.6 6 8.6 12l6 6"/>',
  chevronRight: '<path d="M9.4 6l6 6-6 6"/>',
  chevronDown: '<path d="M6 9.4l6 6 6-6"/>',
  more: '<circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none"/>',

  // 状态
  volume: '<path d="M4 9.4h3l4.2-3.6v12.4L7 14.6H4z"/><path d="M15.2 8.6a4.8 4.8 0 0 1 0 6.8"/><path d="M17.9 6a8.4 8.4 0 0 1 0 12"/>',
  volumeOff: '<path d="M4 9.4h3l4.2-3.6v12.4L7 14.6H4z"/><path d="M15.4 9.6l4.6 4.8M20 9.6l-4.6 4.8"/>',
  mute: '<path d="M4 9.4h3l4.2-3.6v12.4L7 14.6H4z"/><path d="M15.4 9.6l4.6 4.8M20 9.6l-4.6 4.8"/>',
  mic: '<rect x="9" y="2.8" width="6" height="11.2" rx="3"/><path d="M5.4 11.2a6.6 6.6 0 0 0 13.2 0"/><path d="M12 17.8v3.4"/><path d="M8.6 21.2h6.8"/>',
  broadcast: '<circle cx="12" cy="12" r="2.2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4"/><path d="M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/>',
  camera: '<rect x="3.2" y="6.4" width="12.6" height="11.2" rx="2.4"/><path d="M15.8 11l4.6-2.8v7.6L15.8 13z"/>',
  sound: '<path d="M4 9.4h3l4.2-3.6v12.4L7 14.6H4z"/><path d="M15.2 8.6a4.8 4.8 0 0 1 0 6.8"/>',
  clock: '<circle cx="12" cy="12" r="8.8"/><path d="M12 7v5.2l3.4 2"/>',
  timer: '<path d="M9.6 2.8h4.8"/><circle cx="12" cy="13.6" r="7.2"/><path d="M12 9.4v4.4l3 1.8"/>',
  warn: '<path d="M12 3.6 21.2 20H2.8z"/><path d="M12 9.4v4.8"/><circle cx="12" cy="17.4" r="1" fill="currentColor" stroke="none"/>',
  info: '<circle cx="12" cy="12" r="8.8"/><path d="M12 11v5.4"/><circle cx="12" cy="7.8" r="1.1" fill="currentColor" stroke="none"/>',
  error: '<circle cx="12" cy="12" r="8.8"/><path d="M8.8 8.8l6.4 6.4M15.2 8.8l-6.4 6.4"/>',
  ok: '<circle cx="12" cy="12" r="8.8"/><path d="M8 12.2 11 15.2l5-5.4"/>',
  wifi: '<path d="M4 9.4a12 12 0 0 1 16 0"/><path d="M7 12.6a7.6 7.6 0 0 1 10 0"/><path d="M10 15.8a3.4 3.4 0 0 1 4 0"/><circle cx="12" cy="19" r="1.1" fill="currentColor" stroke="none"/>',
  offline: '<path d="M4 9.4a12 12 0 0 1 16 0"/><path d="M7 12.6a7.6 7.6 0 0 1 10 0"/><path d="M10 15.8a3.4 3.4 0 0 1 4 0"/><circle cx="12" cy="19" r="1.1" fill="currentColor" stroke="none"/><path d="M3.4 3.4 20.6 20.6"/>',
  sync: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4.2V9.4h-5.2"/>',

  // 设备
  windows: '<rect x="3.6" y="3.6" width="7.4" height="7.4" rx="1"/><rect x="13" y="3.6" width="7.4" height="7.4" rx="1"/><rect x="3.6" y="13" width="7.4" height="7.4" rx="1"/><rect x="13" y="13" width="7.4" height="7.4" rx="1"/>',
  android: '<path d="M6 10.2a6 6 0 0 1 12 0v6.4a1.6 1.6 0 0 1-1.6 1.6H7.6A1.6 1.6 0 0 1 6 16.6z"/><path d="M8.4 5.4 7.2 3.6M15.6 5.4l1.2-1.8"/><circle cx="9.8" cy="11.4" r=".9" fill="currentColor" stroke="none"/><circle cx="14.2" cy="11.4" r=".9" fill="currentColor" stroke="none"/>',
  phone: '<rect x="6.6" y="2.6" width="10.8" height="18.8" rx="2.2"/><path d="M10.8 18.4h2.4"/>',
  desktop: '<rect x="3" y="4.2" width="18" height="12.2" rx="1.8"/><path d="M9 20h6M12 16.4V20"/>',
  server: '<rect x="3.4" y="4" width="17.2" height="6.2" rx="1.8"/><rect x="3.4" y="13.8" width="17.2" height="6.2" rx="1.8"/><path d="M7 7.1h.1M7 16.9h.1"/>',
  lock: '<rect x="5" y="10" width="14" height="10.4" rx="2"/><path d="M8.4 10V7.2a3.6 3.6 0 0 1 7.2 0V10"/><circle cx="12" cy="15.2" r="1.1" fill="currentColor" stroke="none"/>',
  shield: '<path d="M12 3 5 5.8v5.4c0 4.2 2.8 7.8 7 9.8 4.2-2 7-5.6 7-9.8V5.8z"/>',
  school: '<path d="M3.4 11 12 4.2 20.6 11"/><path d="M5.2 10.4v9.4h13.6v-9.4"/><path d="M9.6 19.8v-5.4h4.8v5.4"/>',
  template: '<rect x="3.4" y="3.4" width="7.2" height="7.2" rx="1.4"/><rect x="13.4" y="3.4" width="7.2" height="7.2" rx="1.4"/><rect x="3.4" y="13.4" width="7.2" height="7.2" rx="1.4"/><rect x="13.4" y="13.4" width="7.2" height="7.2" rx="1.4"/>',
  shift: '<path d="M12 3.6v16.8"/><path d="M7.4 8.2 12 3.6l4.6 4.6"/><path d="M7.4 15.8 12 20.4l4.6-4.6"/>',
  user: '<circle cx="12" cy="8.2" r="3.8"/><path d="M4.8 20.4a7.4 7.4 0 0 1 14.4 0"/>',
  logout: '<path d="M9.4 4.4H5.8A1.8 1.8 0 0 0 4 6.2v11.6a1.8 1.8 0 0 0 1.8 1.8h3.6"/><path d="M15 8.2 18.8 12 15 15.8"/><path d="M9.6 12h9.2"/>',
  key: '<circle cx="8.4" cy="14.8" r="4.4"/><path d="M11.8 12.2 20 4M16.4 4h3.8v3.8"/>',
  database: '<ellipse cx="12" cy="5.8" rx="7.4" ry="2.8"/><path d="M4.6 5.8v12.4c0 1.5 3.3 2.8 7.4 2.8s7.4-1.3 7.4-2.8V5.8"/><path d="M4.6 12c0 1.5 3.3 2.8 7.4 2.8s7.4-1.3 7.4-2.8"/>',
  link: '<path d="M10.2 13.8a4 4 0 0 0 5.6 0l2.4-2.4a4 4 0 0 0-5.6-5.6l-1.2 1.2"/><path d="M13.8 10.2a4 4 0 0 0-5.6 0l-2.4 2.4a4 4 0 0 0 5.6 5.6l1.2-1.2"/>',
  copy: '<rect x="8.6" y="8.6" width="11.4" height="11.4" rx="2"/><path d="M15.4 8.6V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.4a2 2 0 0 0 2 2h2.6"/>',
  file: '<path d="M13.8 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.2z"/><path d="M13.8 3v5.2H19"/>',
  music: '<circle cx="7.2" cy="17.6" r="2.6"/><circle cx="17.4" cy="15.4" r="2.6"/><path d="M9.8 17.6V7l10.2-2v10.4"/>',
  moon: '<path d="M20 14.4A8.4 8.4 0 0 1 9.6 4 8.6 8.6 0 1 0 20 14.4z"/>',
  sun: '<circle cx="12" cy="12" r="4.1"/><path d="M12 2.6v2.5M12 18.9v2.5M2.6 12h2.5M18.9 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/>',
};

/** 生成 SVG 图标元素 */
export function icon(name, size = 20, extraClass = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `icon ${extraClass}`.trim());
  svg.innerHTML = PATHS[name] || PATHS.info;
  return svg;
}

/** 生成 SVG 图标 HTML 字符串（仅用于 innerHTML） */
export function iconHTML(name, size = 20, extraClass = '') {
  const body = PATHS[name] || PATHS.info;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="icon ${extraClass}">${body}</svg>`;
}

/** 平台 -> 图标名 */
export function platformIconName(platform) {
  switch (String(platform || '').toLowerCase()) {
    case 'windows': return 'windows';
    case 'android': return 'android';
    case 'ios':
    case 'ipados': return 'phone';
    default: return 'desktop';
  }
}
