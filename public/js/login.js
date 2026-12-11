/**
 * 登录页
 * PIN 数字键盘（触摸友好）+ 键盘输入；登录成功后回调应用启动。
 */

import { h, storageGet } from './util.js';
import { icon } from './icons.js';
import { api, token } from './api.js';
import { toastError } from './ui.js';
import { LOGO_FULL_SVG } from './logo-mark.js';

/**
 * 挂载登录页
 * @param {HTMLElement} root
 * @param {{pinEnabled:boolean, notice?:string, onSuccess:Function}} options
 * @returns {{destroy:Function}}
 */
export function mountLogin(root, { pinEnabled = true, notice = '', onSuccess }) {
  root.innerHTML = '';
  root.hidden = false;

  let pin = '';
  let busy = false;
  const keypadDisabled = !pinEnabled;

  const dots = h('div', { class: 'pin-dots', 'aria-label': '已输入 PIN 位数' });
  const hint = h('p', { class: 'login-hint', text: notice || (pinEnabled ? '请输入中控台 PIN' : '当前未启用 PIN，直接进入即可') });
  const errorLine = h('p', { class: 'login-error', role: 'alert' });

  function renderDots() {
    dots.innerHTML = '';
    for (let i = 0; i < 8; i += 1) {
      const filled = i < pin.length;
      dots.appendChild(h('span', { class: `pin-dot ${filled ? 'is-filled' : ''}` }));
    }
    dots.setAttribute('data-length', String(pin.length));
  }

  const loginBtn = h('button', {
    class: 'btn btn-primary login-submit',
    type: 'button',
    disabled: pinEnabled && pin.length < 4 ? '' : null,
  }, icon(pinEnabled ? 'lock' : 'dashboard', 18), pinEnabled ? '登录中控台' : '进入中控台');
  loginBtn.addEventListener('click', (event) => {
    event.preventDefault();
    submit();
  });

  // 数字键盘
  const keys = [];
  for (let digit = 1; digit <= 9; digit += 1) keys.push(String(digit));
  keys.push('clear', '0', 'del');

  const keypad = h('div', { class: 'pin-keypad', role: 'group', 'aria-label': 'PIN 数字键盘' },
    keys.map((key) => {
      if (key === 'clear') {
        const btn = h('button', { class: 'key key-fn', type: 'button', 'aria-label': '清空' }, '清空');
        btn.addEventListener('click', () => { pin = ''; renderDots(); updateSubmit(); });
        return btn;
      }
      if (key === 'del') {
        const btn = h('button', { class: 'key key-fn', type: 'button', 'aria-label': '删除' }, icon('close', 20));
        btn.addEventListener('click', () => { pin = pin.slice(0, -1); renderDots(); updateSubmit(); });
        return btn;
      }
      const btn = h('button', { class: 'key', type: 'button', text: key });
      btn.addEventListener('click', () => pressDigit(key));
      return btn;
    }),
  );

  function updateSubmit() {
    if (pinEnabled) loginBtn.disabled = pin.length < 4;
  }

  function pressDigit(digit) {
    if (busy || pin.length >= 8) return;
    pin += digit;
    errorLine.textContent = '';
    renderDots();
    updateSubmit();
  }

  const card = h('div', { class: 'login-card' },
    h('div', { class: 'login-brand' },
      h('span', { class: 'login-logo', html: LOGO_FULL_SVG }),
      h('div', {},
        h('h1', { class: 'login-title', text: 'TimeMane' }),
        h('p', { class: 'login-subtitle', text: '校园铃声中控台' }),
      ),
    ),
    pinEnabled ? h('div', { class: 'pin-area' }, dots, hint, errorLine) : h('div', { class: 'pin-area' }, hint, errorLine),
    pinEnabled ? keypad : null,
    loginBtn,
    h('p', { class: 'login-foot' },
      icon('wifi', 14),
      h('span', { text: `局域网访问 · ${location.host} · 数据保存在服务器` }),
    ),
  );

  const wrap = h('div', { class: 'login-wrap' },
    h('div', { class: 'login-bg-glow' }),
    card,
  );
  root.appendChild(wrap);
  renderDots();

  let destroyed = false;

  async function submit() {
    if (busy) return;
    if (!pinEnabled) {
      onSuccess && onSuccess();
      return;
    }
    if (pin.length < 4) {
      errorLine.textContent = 'PIN 至少 4 位';
      return;
    }
    busy = true;
    loginBtn.classList.add('is-busy');
    loginBtn.disabled = true;
    errorLine.textContent = '';
    try {
      const res = await api.login(pin);
      if (!res || !res.token) throw new Error('登录失败，请重试');
      token.set(res.token);
      if (onSuccess) onSuccess();
    } catch (error) {
      const message = error?.status === 401 ? 'PIN 错误，请重新输入' : error?.message || '登录失败，请重试';
      errorLine.textContent = message;
      card.classList.remove('shake');
      // 触发抖动动画
      void card.offsetWidth;
      card.classList.add('shake');
      pin = '';
      renderDots();
      updateSubmit();
    } finally {
      busy = false;
      loginBtn.classList.remove('is-busy');
      updateSubmit();
    }
  }

  function onKeydown(event) {
    if (!pinEnabled) {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
      return;
    }
    if (/^\d$/.test(event.key)) {
      event.preventDefault();
      pressDigit(event.key);
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      pin = pin.slice(0, -1);
      renderDots();
      updateSubmit();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    } else if (event.key === 'Escape') {
      pin = '';
      renderDots();
      updateSubmit();
    }
  }

  document.addEventListener('keydown', onKeydown);

  // 记住上次使用的学校名之类无需存储；这里仅保持登录页干净

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      document.removeEventListener('keydown', onKeydown);
      root.innerHTML = '';
      root.hidden = true;
    },
  };
}
