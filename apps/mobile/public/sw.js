const CACHE_NAME = 'cure-mobile-shell-v1.0.1';

function resolveScopeUrls() {
  const scopeBase = new URL('./', self.registration ? self.registration.scope : self.location.href).href;
  const indexUrl = new URL('./index.html', scopeBase).href;
  return {
    scopeBase,
    indexUrl,
    precache: [
      scopeBase,
      indexUrl,
      new URL('./bootstrap-appearance.js', scopeBase).href,
      new URL('./manifest.webmanifest', scopeBase).href,
      new URL('./icon.svg', scopeBase).href
    ]
  };
}

self.addEventListener('install', (event) => {
  const { precache } = resolveScopeUrls();
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(precache).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.includes('/api/') ||
    url.pathname.includes('/v1/') ||
    url.pathname.endsWith('/health')
  ) {
    return;
  }

  const { indexUrl } = resolveScopeUrls();

  // Navigation requests: network-first so new deployments arrive promptly, fallback to scoped index.html offline
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(indexUrl, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(indexUrl).then((hit) => hit || caches.match(req)))
    );
    return;
  }

  // Hashed static assets & fonts: cache-first with background fill
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
    })
  );
});
