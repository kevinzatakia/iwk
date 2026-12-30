// sw.js — Service worker: opens the client portal without internet, and publishes updates.
//
//   • The portal page and its own files are NETWORK-FIRST: with a working connection
//     clients always get the live version. The stored copy is used only when the
//     network fails or is very slow. Every other page is left to the browser.
//   • Saved policies are NOT here. They live in IndexedDB (js/portal-offline.js), so
//     purging caches on a release never deletes them.
//   • Needs 'self' in connect-src of the CSP (.htaccess). Without it this worker's
//     fetches fail, install fails, and the previous worker simply stays in place.
//   • Push / notification handling is further below.
// The page (js/pwa.js) reloads once when a new worker takes control, so installed
// home-screen apps jump to the latest version by themselves.
//
// ── TO PUBLISH AN UPDATE: bump CACHE_NAME (e.g. v28 → v29), commit, deploy. ──────

const CACHE_NAME = 'kevin-app-v28';
const VIEWER_CACHE = 'portal-viewer-3.11.174'; // PDF viewer, filled by js/portal-offline.js

const PAGE = '/portal';
// Needed to open the portal offline: stored when the worker installs.
const CORE = [PAGE, '/css/styles.css', '/css/portal.css', '/js/portal-offline.js', '/js/portal.js',
  '/js/pwa.js', '/js/lic-plans.js', '/js/analytics.js', '/manifest.json', '/icons/icon-192.png'];
// Stored the first time the portal loads them.
const EXTRA = ['/js/jspdf.umd.min.js', '/js/jspdf.plugin.autotable.min.js'];
const FILES = new Set(CORE.concat(EXTRA));
const PAGE_WAIT = 5000;  // ms before a slow connection gets the stored copy
const FILE_WAIT = 8000;
const storedPages = new Set(); // open pages that came from the store: their files do too

self.addEventListener('install', (event) => {
  self.skipWaiting(); // Activate immediately — bypass the "waiting" phase.
  event.waitUntil(
    caches.open(CACHE_NAME).then((c) => c.addAll(CORE.map((u) => new Request(u, { cache: 'no-cache' }))))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    // Purge the caches of older versions, then take control of open pages now.
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE_NAME && n !== VIEWER_CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) { return; }
  if (req.mode === 'navigate') {
    if (url.pathname === PAGE || url.pathname === PAGE + '.html') { networkFirst(event, PAGE, PAGE_WAIT); }
    return;
  }
  if (url.pathname.startsWith('/js/pdfjs/')) {
    event.respondWith(caches.match(url.pathname, { cacheName: VIEWER_CACHE }).then((hit) => hit || fetch(req)));
    return;
  }
  if (FILES.has(url.pathname)) { networkFirst(event, url.pathname, storedPages.has(event.clientId) ? 0 : FILE_WAIT); }
});

function networkFirst(event, key, wait) {
  const live = fetch(event.request);
  // Keep the stored copy current, also when the slow reply arrives after `wait`.
  event.waitUntil(live.then((res) => {
    if (!res.ok || res.redirected) { return; }
    const copy = res.clone();
    return caches.open(CACHE_NAME).then((c) => c.put(key, copy));
  }).catch(() => {}));
  event.respondWith(caches.match(key, { cacheName: CACHE_NAME }).then((stored) => {
    if (!stored) { return live; }
    return Promise.race([
      live.then((res) => (res.status >= 500 ? stored : res), () => stored),
      new Promise((resolve) => setTimeout(() => resolve(stored), wait))
    ]).then((res) => {
      if (res === stored && event.resultingClientId) { storedPages.add(event.resultingClientId); }
      return res;
    });
  }));
}

// ── Notifications ─────────────────────────────────────────────────────────────
// The portal shows OS notifications itself (via registration.showNotification)
// for new in-app alerts while the app is open or backgrounded. This `push` handler
// is here so the worker is ready for a real server-side Web Push sender later — it
// stays dormant until a push subscription + sender exist.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { message: event.data && event.data.text() }; }
  const title = data.title || 'Insure It With Kevin';
  const options = {
    body: data.message || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: data.tag || undefined,
    data: { url: data.url || '/portal.html' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Tapping a notification focuses an open portal tab (or opens one) and routes it.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/portal.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const c of clients) {
        if (c.url.indexOf('/portal.html') !== -1 && 'focus' in c) {
          c.postMessage({ type: 'notification-click', url: target });
          return c.focus();
        }
      }
      if (self.clients.openWindow) { return self.clients.openWindow(target); }
    })
  );
});
