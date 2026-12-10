/**
 * 通用 UI 组件：Toast、Modal、确认框、按钮 loading、空状态、表单行等
 */

import { h, clear, storageGet } from './util.js';
import { icon } from './icons.js';

let toastRoot = null;
let modalRoot = null;

/** 初始化（app 启动时调用一次） */
export function initUI() {
  toastRoot = document.getElementById('toast-root');
  modalRoot = document.getElementById('modal-root');
}

/* ------------------------------------------------------------------ Toast */

let toastSeq = 0;

/**
 * 轻提示
 * @param {string} message
 * @param {{type?:'info'|'success'|'error'|'warn', detail?:string, timeout?:number}} options
 */
export function toast(message, options = {}) {
  if (!toastRoot) return () => {};
  const { type = 'info', detail = '', timeout = type === 'error' ? 4600 : 3000 } = options;
  const iconName = { success: 'ok', error: 'error', warn: 'warn', info: 'info' }[type] || 'info';
  const id = ++toastSeq;

  const closeBtn = h('button', {
    class: 'toast-close',
    type: 'button',
    'aria-label': '关闭提示',
    onClick: () => remove(),
  }, icon('close', 14));

  const el = h('div', { class: `toast toast-${type}`, 'data-toast-id': String(id), role: type === 'error' ? 'alert' : 'status' },
    h('span', { class: 'toast-icon' }, icon(iconName, 18)),
    h('div', { class: 'toast-body' },
      h('div', { class: 'toast-msg' }, String(message ?? '')),
      detail ? h('div', { class: 'toast-detail' }, String(detail)) : null,
    ),
    closeBtn,
  );

  let timer = null;
  let removed = false;
  function remove() {
    if (removed) return;
    removed = true;
    clearTimeout(timer);
    el.classList.add('toast-hide');
    setTimeout(() => el.remove(), 230);
  }

  toastRoot.appendChild(el);
  // 最多同时显示 4 条
  const toasts = toastRoot.querySelectorAll('.toast');
  if (toasts.length > 4) toasts[0].remove();
  // 触发进入动画
  requestAnimationFrame(() => el.classList.add('toast-show'));
  if (timeout > 0) timer = setTimeout(remove, timeout);
  return remove;
}

/** 统一错误提示 */
export function toastError(error) {
  const message = error?.message || String(error || '操作失败');
  toast(message, { type: 'error' });
}

/** 结果统计提示：N 成功 / M 失败 */
export function toastResults(results, { successText = '操作完成' } = {}) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length) {
    toast(successText, { type: 'success' });
    return;
  }
  const okCount = list.filter((r) => r && r.ok).length;
  const failList = list.filter((r) => r && !r.ok);
  if (!failList.length) {
    toast(`${successText}：${okCount} 个目标成功`, { type: 'success' });
    return;
  }
  if (!okCount) {
    toast('播放失败', {
      type: 'error',
      detail: failList.map((r) => `${r.speakerName || r.speakerId || '目标'}：${r.detail || '失败'}`).join('；').slice(0, 180),
    });
    return;
  }
  toast(`部分成功（${okCount} 成功 / ${failList.length} 失败）`, {
    type: 'warn',
    detail: failList.map((r) => `${r.speakerName || r.speakerId || '目标'}：${r.detail || '失败'}`).join('；').slice(0, 180),
  });
}

/* ------------------------------------------------------------------ Modal */

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 打开模态框
 * @param {{
 *  title?: string,
 *  subtitle?: string,
 *  content: Node|Node[]|string,
 *  footer?: Node|Node[]|null,
 *  actions?: Array<{label:string, variant?:string, onClick?:Function, type?:string, form?:string, autofocus?:boolean}>,
 *  size?: 'sm'|'md'|'lg',
 *  dismissible?: boolean,
 *  onClose?: Function,
 *  initialFocus?: HTMLElement
 * }} options
 * @returns {{ el: HTMLElement, close: Function, body: HTMLElement, setBusy: Function }}
 */
export function openModal(options = {}) {
  const {
    title = '',
    subtitle = '',
    content,
    footer = null,
    actions = null,
    size = 'md',
    dismissible = true,
    onClose = null,
    initialFocus = null,
  } = options;

  if (!modalRoot) initUI();
  const previousFocus = document.activeElement;
  const overlay = h('div', { class: 'modal-overlay' });
  const body = h('div', { class: 'modal-body' });
  if (content instanceof Node) body.appendChild(content);
  else if (Array.isArray(content)) content.forEach((node) => node && body.appendChild(node));
  else if (typeof content === 'string') body.innerHTML = content;

  const defaultFooter = Array.isArray(actions) && actions.length
    ? h('div', { class: 'modal-actions' }, actions.map((action) => h('button', {
      type: action.type || 'button',
      class: `btn ${action.variant === 'primary' ? 'btn-primary' : action.variant === 'danger' ? 'btn-danger' : 'btn-ghost'}`,
      form: action.form || null,
      onClick: action.onClick || null,
      autofocus: action.autofocus ? '' : null,
    }, action.label)))
    : null;

  const header = (title || dismissible) ? h('div', { class: 'modal-head' },
    h('div', { class: 'modal-titles' },
      title ? h('h3', { class: 'modal-title', text: title }) : null,
      subtitle ? h('p', { class: 'modal-subtitle', text: subtitle }) : null,
    ),
    dismissible ? h('button', {
      class: 'icon-btn modal-close',
      type: 'button',
      'aria-label': '关闭',
      onClick: () => close(),
    }, icon('close', 18)) : null,
  ) : null;

  const footerNode = footer instanceof Node ? footer : (Array.isArray(footer) ? h('div', { class: 'modal-actions' }, footer) : defaultFooter);

  const modal = h('div', {
    class: `modal modal-${size}`,
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title || '对话框',
  }, header, body, footerNode);

  overlay.appendChild(modal);
  modalRoot.appendChild(overlay);
  modalRoot.hidden = false;
  requestAnimationFrame(() => overlay.classList.add('modal-show'));

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    overlay.classList.remove('modal-show');
    document.removeEventListener('keydown', onKeydown, true);
    setTimeout(() => {
      overlay.remove();
      if (!modalRoot.querySelector('.modal-overlay')) modalRoot.hidden = true;
    }, 340);
    if (previousFocus && typeof previousFocus.focus === 'function') {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        /* 忽略 */
      }
    }
    if (typeof onClose === 'function') onClose();
  }

  function onKeydown(event) {
    if (event.key === 'Escape' && dismissible) {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'Tab') {
      const focusables = Array.from(modal.querySelectorAll(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  document.addEventListener('keydown', onKeydown, true);
  if (dismissible) {
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) close();
    });
  }

  // 聚焦：优先指定元素，其次第一个表单控件，最后关闭按钮
  setTimeout(() => {
    const target = initialFocus
      || modal.querySelector('input:not([disabled]):not([type="hidden"]), select, textarea')
      || modal.querySelector('button, [href]');
    if (target) {
      try {
        target.focus({ preventScroll: true });
        if (target.select && target.tagName === 'INPUT' && target.type === 'text') target.select();
      } catch {
        /* 忽略 */
      }
    }
  }, 60);

  return {
    el: modal,
    body,
    overlay,
    close,
    setBusy(busy) {
      modal.classList.toggle('is-busy', Boolean(busy));
      modal.querySelectorAll('.modal-actions button').forEach((btn) => {
        if (!btn.classList.contains('modal-close')) btn.disabled = Boolean(busy);
      });
    },
  };
}

/* ---------------------------------------------------------------- 浮层 */

let activePopover = null;

/**
 * 轻量浮层：点击外部 / Esc / 滚动 / 缩放自动关闭，自动避让视口边缘。
 * 对同一个锚点再次调用会关闭（实现"点按钮开关面板"）。
 * @param {HTMLElement} anchor 定位锚点
 * @param {Node|Node[]|string} content 面板内容
 * @param {{align?:'start'|'end', className?:string, onClose?:Function}} [options]
 * @returns {{el:HTMLElement, close:Function}|null}
 */
export function openPopover(anchor, content, { align = 'start', className = '', onClose = null } = {}) {
  if (!(anchor instanceof HTMLElement)) return null;
  if (activePopover && activePopover.anchor === anchor) {
    activePopover.close();
    return null;
  }
  if (activePopover) activePopover.close();

  const panel = h('div', { class: `popover ${className}`.trim(), role: 'dialog' });
  if (content instanceof Node) panel.appendChild(content);
  else if (Array.isArray(content)) content.forEach((node) => node && panel.appendChild(node));
  else if (typeof content === 'string') panel.innerHTML = content;
  document.body.appendChild(panel);

  function place() {
    const rect = anchor.getBoundingClientRect();
    const width = panel.offsetWidth || 300;
    const height = panel.offsetHeight || 200;
    const margin = 10;
    let left = align === 'end' ? rect.right - width : rect.left;
    left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
    let top = rect.bottom + 8;
    if (top + height > window.innerHeight - margin) {
      const above = rect.top - height - 8;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - height - margin);
    }
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }
  place();
  requestAnimationFrame(() => panel.classList.add('popover-show'));

  let closed = false;
  const popover = {
    el: panel,
    anchor,
    place,
    close() {
      if (closed) return;
      closed = true;
      if (activePopover === popover) activePopover = null;
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
      panel.classList.remove('popover-show');
      setTimeout(() => panel.remove(), 180);
      if (typeof onClose === 'function') onClose();
    },
  };

  function onDocDown(event) {
    if (panel.contains(event.target) || anchor.contains(event.target)) return;
    popover.close();
  }
  function onKey(event) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      popover.close();
    }
  }
  function onResize() {
    popover.close();
  }
  function onScroll(event) {
    if (panel.contains(event.target)) return;
    popover.close();
  }

  document.addEventListener('mousedown', onDocDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  window.addEventListener('scroll', onScroll, true);
  activePopover = popover;
  return popover;
}

/** 关闭当前浮层（若有） */
export function closePopover() {
  if (activePopover) activePopover.close();
}

/** 当前是否已打开浮层 */
export function hasPopover() {
  return Boolean(activePopover);
}

/* -------------------------------------------------------------- 确认对话框 */

/**
 * 删除/危险操作二次确认
 * @returns {Promise<boolean>}
 */
export function confirmDialog(options = {}) {
  const {
    title = '确认操作',
    message = '此操作不可撤销，确定继续吗？',
    detail = '',
    confirmText = '确认',
    cancelText = '取消',
    danger = true,
  } = options;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const content = h('div', { class: 'confirm-content' },
      h('div', { class: `confirm-icon ${danger ? 'danger' : 'warn'}` }, icon(danger ? 'warn' : 'info', 24)),
      h('div', { class: 'confirm-lines' },
        h('p', { class: 'confirm-message', text: message }),
        detail ? h('p', { class: 'confirm-detail', text: detail }) : null,
      ),
    );

    const modal = openModal({
      title,
      content,
      size: 'sm',
      actions: [
        { label: cancelText, variant: 'ghost', onClick: () => { finish(false); modal.close(); } },
        {
          label: confirmText,
          variant: danger ? 'danger' : 'primary',
          onClick: () => { finish(true); modal.close(); },
        },
      ],
      onClose: () => finish(false),
    });
  });
}

/* ---------------------------------------------------------------- 通用组件 */

/** 页面标题区 */
export function pageHead({ title, desc = '', actions = [] }) {
  return h('div', { class: 'page-head' },
    h('div', { class: 'page-head-text' },
      h('h2', { class: 'page-title', text: title }),
      desc ? h('p', { class: 'page-desc', text: desc }) : null,
    ),
    actions && actions.length ? h('div', { class: 'page-head-actions' }, actions) : null,
  );
}

/** 卡片容器 */
export function card({ title = '', desc = '', iconName = '', actions = null, className = '', children = [] } = {}) {
  return h('section', { class: `card ${className}`.trim() },
    (title || actions) ? h('div', { class: 'card-head' },
      h('div', { class: 'card-titles' },
        title ? h('h3', { class: 'card-title' }, iconName ? icon(iconName, 18) : null, h('span', { text: title })) : null,
        desc ? h('p', { class: 'card-desc', text: desc }) : null,
      ),
      actions ? h('div', { class: 'card-actions' }, actions) : null,
    ) : null,
    h('div', { class: 'card-body' }, children),
  );
}

/** 空状态（内联 SVG 插画） */
export function emptyState({ iconName = 'bell', title = '暂无数据', desc = '', actionLabel = '', onAction = null, compact = false } = {}) {
  return h('div', { class: `empty-state ${compact ? 'empty-compact' : ''}` },
    h('div', { class: 'empty-art' }, icon(iconName, compact ? 26 : 34)),
    h('div', { class: 'empty-title', text: title }),
    desc ? h('p', { class: 'empty-desc', text: desc }) : null,
    actionLabel && onAction
      ? h('button', { class: 'btn btn-primary', type: 'button', onClick: onAction }, actionLabel)
      : null,
  );
}

/** 加载占位 */
export function loadingBlock(text = '加载中…') {
  return h('div', { class: 'loading-block', role: 'status' },
    h('span', { class: 'spinner' }),
    h('span', { text }),
  );
}

/** 小徽章 */
export function badge(text, tone = 'neutral', iconName = '') {
  return h('span', { class: `badge badge-${tone}` }, iconName ? icon(iconName, 13) : null, h('span', { text: String(text) }));
}

/** spinner 元素 */
export function spinner(size = 16) {
  return h('span', { class: 'spinner', style: { width: `${size}px`, height: `${size}px` }, 'aria-hidden': 'true' });
}

/** 按钮 busy 态切换 */
export function setBusy(button, busy) {
  if (!button) return;
  if (busy) {
    button.dataset.busy = '1';
    button.disabled = true;
    button.classList.add('is-busy');
    button.setAttribute('aria-busy', 'true');
  } else {
    delete button.dataset.busy;
    button.disabled = false;
    button.classList.remove('is-busy');
    button.removeAttribute('aria-busy');
  }
}

/**
 * 执行一次异步操作，自动处理按钮 loading 与错误 Toast
 * @param {HTMLElement|null} button
 * @param {Function} task
 */
export async function runAction(button, task) {
  if (button && button.dataset.busy === '1') return undefined;
  setBusy(button, true);
  try {
    return await task();
  } catch (error) {
    toastError(error);
    return undefined;
  } finally {
    setBusy(button, false);
  }
}

/** 表单行 */
export function formRow({ label, control, hint = '', required = false, className = '' }) {
  return h('label', { class: `form-row ${className}`.trim() },
    h('span', { class: 'form-label' }, label, required ? h('em', { class: 'required', text: '*' }) : null),
    control,
    hint ? h('span', { class: 'form-hint', text: hint }) : null,
  );
}

/** 开关行（标签 + 说明 + 开关） */
export function switchField({ label, desc = '', checked = false, onChange, id, disabled = false }) {
  const inputId = id || `sw-${Math.random().toString(36).slice(2, 9)}`;
  const input = h('input', {
    type: 'checkbox',
    id: inputId,
    class: 'switch-input',
    checked: Boolean(checked),
    disabled,
    onChange,
  });
  return h('label', { class: 'switch-field', for: inputId },
    h('span', { class: 'switch-text' },
      h('span', { class: 'switch-label', text: label }),
      desc ? h('span', { class: 'switch-desc', text: desc }) : null,
    ),
    h('span', { class: `switch ${disabled ? 'is-disabled' : ''}`.trim() }, input, h('span', { class: 'switch-track' }, h('span', { class: 'switch-thumb' }))),
  );
}

/** 下拉选择 */
export function selectControl(options, value, { onChange = null, id = '' } = {}) {
  return h('select', { class: 'input select', id, onChange },
    options.map((opt) => {
      if (typeof opt === 'string') opt = { value: opt, label: opt };
      return h('option', { value: opt.value, selected: String(opt.value) === String(value ?? '') ? '' : null, disabled: opt.disabled }, opt.label);
    }),
  );
}

/** 结果色标 -> 文案 */
export const RESULT_LABEL = {
  ok: '成功',
  fail: '失败',
  skip: '跳过',
  warn: '警告',
};

/** 结果色标 -> 色调 */
export function resultTone(result) {
  switch (result) {
    case 'ok': return 'ok';
    case 'fail': return 'danger';
    case 'skip': return 'warn';
    case 'warn': return 'warn';
    default: return 'neutral';
  }
}

/** 记住上次访问的页面（用于登录后恢复） */
export function rememberPage(pageId) {
  try {
    sessionStorage.setItem('tm_last_page', pageId);
  } catch {
    /* 忽略 */
  }
}

export function readRememberedPage() {
  try {
    return sessionStorage.getItem('tm_last_page') || storageGet('tm_last_page', '');
  } catch {
    return '';
  }
}
