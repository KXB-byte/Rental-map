/* 租房整理 Service Worker：缓存优先秒开，后台静默更新（stale-while-revalidate） */
const CACHE = 'zufang-shell-v5';
const ASSETS = [
  './',
  './index.html',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c =>
      // no-cache：绕过浏览器 HTTP 缓存，确保预存的是最新文件
      Promise.all(ASSETS.map(u =>
        fetch(u, { cache: 'no-cache' }).then(r => { if (r && r.ok) return c.put(u, r); })
      ))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // 只接管同源静态资源；高德 API / 瓦片等一律走网络
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  if (url.pathname.indexOf('version.json') !== -1) return; // 版本探测始终走网络
  e.respondWith(
    caches.match(e.request).then(hit => {
      // no-cache：绕过浏览器 HTTP 缓存，避免拿到过期旧文件导致版本对不上
      const fresh = fetch(e.request, { cache: 'no-cache' })
        .then(resp => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE).then(c => c.put(e.request, copy));
          }
          return resp;
        })
        .catch(() => hit);
      return hit || fresh;
    })
  );
});
