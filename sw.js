// Service Worker: macht die App offline nutzbar (auch die 32-MB-Engine wird nur einmal geladen).
const CACHE = 'schnitt-v3';
const V = '?v=3'; // gleich wie in index.html und den Importen
const SHELL = ['./', './index.html', './style.css' + V, './app.js' + V, './engine.js' + V, './preview.js' + V, './thumbs.js' + V, './icons.js' + V, './manifest.webmanifest', './icons/icon-180.png', './icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// App-Dateien: zuerst Netz (damit Updates ankommen), sonst Cache. Engine: zuerst Cache.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  const isVendor = req.url.includes('/vendor/');
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (isVendor) {
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    }
    try {
      // immer beim Server nachfragen (sonst liefert der Browser-Cache bis zu 10 Min. alte Dateien)
      const fresh = req.mode === 'navigate' ? new Request(req.url, { cache: 'no-cache' }) : new Request(req, { cache: 'no-cache' });
      const res = await fetch(fresh);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch (_) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      throw _;
    }
  })());
});
