/**
 * QueenCosy Fast Scan - Offline-First Service Worker
 * Caches core app shell assets so the loading-bay PWA opens instantly even with weak parking-lot Wi-Fi/4G.
 * Compatible with both Vercel cleanUrls (/fast-scan) and static servers (/fast-scan.html).
 */
const CACHE_NAME = 'qc-fast-scan-v4.5';
const SHELL_ASSETS = [
  './fast-scan',
  './split-pairing-service.js',
  './fast-scan.js',
  './fast-scan-audio.js',
  './fast-scan-camera.js',
  './fast-scan-import.js',
  './sync-service.js',
  './style.css',
  './manifest.json',
  './xlsx.full.min.js',
  './html5-qrcode.min.js',
  './supabase.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        SHELL_ASSETS.map((asset) =>
          fetch(asset).then((res) => {
            if (res && res.status === 200 && !res.redirected) {
              return cache.put(asset, res);
            }
          }).catch(() => {})
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url || '';
  // Never intercept Supabase API calls (network-only for live database sync)
  if (url.includes('supabase.co') || event.request.method !== 'GET') return;

  // Network-first with cache fallback so Vercel updates apply immediately when online
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200 && !res.redirected) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
