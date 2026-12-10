'use strict';

/* Yousj Chat Service Worker：只缓存应用外壳（cache-first），API 请求一律走网络 */
const CACHE = 'yousj-chat-v1';
const ASSETS = [
  './',
  './index.html',
  './app.js',
  './style.css',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // 只处理本站的 app shell 文件；API（/api/*）和 Socket.io 一律走网络
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  const isShell = ASSETS.some((a) => {
    const p = new URL(a, self.location.href).pathname;
    return p === path;
  }) || path === '/' || path.endsWith('/index.html');
  if (!isShell) return;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        if (resp && resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return resp;
      });
    })
  );
});
