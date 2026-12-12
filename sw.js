// Kitty & Sam — service worker.
// Caches the app shell so it opens instantly (and offline), and shows push
// notifications. Bump CACHE_VERSION whenever app files change so phones
// pick up the new build instead of a stale shell.
//
// Note: on iPhone, push only works when the app has been added to the Home
// Screen (iOS 16.4+). The Settings screen explains this in plain words.

const CACHE_VERSION = 'ks-v1';
const SHELL = [
  './',
  './index.html',
  './css/styles.css',
  './js/app.js',
  './js/core.js',
  './js/config.js',
  './js/mock-backend.js',
  './js/supabase-backend.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Only handle our own shell files; API/Realtime traffic goes to network.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(cached => {
      const network = fetch(event.request).then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then(cache => cache.put(event.request, copy));
        }
        return res;
      }).catch(() => cached);
      // Stale-while-revalidate: instant open, fresh files next time.
      return cached || network;
    })
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* plain text push */ }
  const title = data.title || 'Kitty & Sam';
  const options = {
    body: data.body || 'Something new in your space 💜',
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    tag: data.tag || 'ks',
    renotify: true,
    data: { url: data.url || './' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(new URL(target, self.registration.scope).href).catch(() => {});
          return client.focus();
        }
      }
      return self.clients.openWindow(new URL(target, self.registration.scope).href);
    })
  );
});
