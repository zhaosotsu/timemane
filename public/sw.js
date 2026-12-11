/**
 * TimeMane App Shell Service Worker
 * - 预缓存界面外壳，断网也能打开中控台 UI
 * - /api/* 与 /audio/* 永不缓存（实时数据与音频流）
 * - 静态资源网络优先，失败回退缓存；版本号变更时清理旧缓存
 */

const VERSION = '1.12.0';
const SHELL_CACHE = `tm-shell-v${VERSION}`;
const PAGE_CACHE = `tm-page-v${VERSION}`;

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/player.html',
  '/camera.html',
  '/style.css',
  '/app.js',
  '/manifest.webmanifest',
  '/js/util.js',
  '/js/icons.js',
  '/js/theme.js',
  '/js/store.js',
  '/js/model.js',
  '/js/api.js',
  '/js/ui.js',
  '/js/audio.js',
  '/js/talk-client.js',
  '/js/receiver.js',
  '/js/player-page.js',
  '/js/camera-page.js',
  '/js/presence.js',
  '/js/sse.js',
  '/js/login.js',
  '/js/logo-mark.js',
  '/js/pages/dashboard.js',
  '/js/pages/schedules.js',
  '/js/pages/bells.js',
  '/js/pages/talk.js',
  '/js/pages/speakers.js',
  '/js/pages/calendar.js',
  '/js/pages/logs.js',
  '/js/pages/settings.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // 单个资源缺失不应导致整个安装失败
    await Promise.allSettled(
      SHELL_ASSETS.map((url) => cache.add(new Request(url, { cache: 'reload' }))),
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => (key.startsWith('tm-shell-') || key.startsWith('tm-page-')) && key !== SHELL_CACHE && key !== PAGE_CACHE)
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/** 是否属于不缓存的接口路径 */
function isBypass(url) {
  return url.pathname.startsWith('/api/')
    || url.pathname.startsWith('/audio/')
    || url.pathname === '/sw.js';
}

async function networkFirst(request) {
  const cache = await caches.open(PAGE_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      // 复制一份写入缓存（流只能消费一次）
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    const cached = await cache.match(request, { ignoreSearch: false });
    if (cached) return cached;
    const shell = await caches.open(SHELL_CACHE);
    const fallback = await shell.match(request);
    if (fallback) return fallback;
    if (request.mode === 'navigate') {
      const index = await shell.match('/index.html');
      if (index) return index;
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (isBypass(url)) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }
  event.respondWith(networkFirst(request));
});
