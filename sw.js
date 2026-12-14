/* ============================================================
   个人阅读角落 — Service Worker（书脊书架 spine-8）
   职责仅限于：预缓存应用静态资源，让应用可离线打开。
   不做离线数据同步、后台任务，也不接触任何书籍数据
   （书籍 / 封面 / 设置全部在 IndexedDB，不经过 Service Worker）。

   发版须知：改动 style.css / app.js / icons 后，需同步更新
   CACHE_VERSION 与 PRECACHE 中对应的版本参数。
   ============================================================ */

const CACHE_VERSION = 'spine-8';
const CACHE_NAME = 'bookshelf-static-' + CACHE_VERSION;

// 应用运行所需的全部静态资源（与 index.html 的引用版本参数保持一致）
const PRECACHE = [
  './',
  './index.html',
  './style.css?v=spine-8',
  './app.js?v=spine-8',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 只处理同源

  // 页面导航：优先网络，失败（离线）时回退到缓存的 index.html
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(res => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy));
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 其余同源静态资源：缓存优先，命中同时后台刷新；未命中则取网络并写入缓存
  event.respondWith(
    caches.match(req).then(cached => {
      const network = fetch(req)
        .then(res => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
