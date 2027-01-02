// Consent Form Platform — Lightweight Network-First Service Worker
// Enables universal PWA installation across Desktop, Android, ChromeOS, and iOS/iPadOS
// while keeping API calls, live sync, version checks, and changelogs always fresh.

const CACHE_NAME = 'cf-pwa-shell-v1';
const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/tailwind.css',
  './css/style.css',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const path = url.pathname;
  // Never intercept dynamic APIs, webhooks, live version checks, changelogs, runtime config, or failover tests
  if (
    path.includes('/api/') ||
    path.includes('/webhook/') ||
    path.endsWith('/version.json') ||
    path.endsWith('/changelog.json') ||
    path.endsWith('/backend/config.js') ||
    url.searchParams.has('simulate_failover')
  ) {
    return;
  }

  // Network-first for all same-origin app shell & static assets (fresh when online, graceful fallback offline)
  event.respondWith(
    fetch(req)
      .then((networkRes) => {
        if (networkRes && networkRes.ok && networkRes.type === 'basic') {
          const copy = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return networkRes;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const fallback = await caches.match('./index.html') || await caches.match('./');
          if (fallback) return fallback;
        }
        return new Response('Offline — please reconnect to load Consent Form Platform.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      })
  );
});
