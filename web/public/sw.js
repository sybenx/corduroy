// Corduroy service worker: the map opens with no signal, and chat alerts
// arrive on the home-screen app.
//
// - App shell (page, scripts, styles, label font, icons): cached on install.
// - Resort package (manifest, boundary, runs, lifts, terrain, imagery): the
//   page posts the manifest after it loads; every file is fetched whole into
//   a cache named for the resort and its package version. Range requests for
//   the tile archives are answered by slicing the cached file. A new
//   package_version gets a new cache and the old one is dropped.
// - Trips, days, chat and the group: network first, last copy when offline.
// - The live stream is never cached.

const SHELL = 'corduroy-shell-v2';
const DATA = 'corduroy-data-v1';
const PKG_PREFIX = 'corduroy-pkg-';

const GLYPHS = ['inter-500', 'inter-700'].flatMap((f) => ['0-255', '256-511', '8192-8447'].map((r) => `/glyphs/${f}/${r}.pbf`));
const STATIC = ['/', '/manifest.webmanifest', '/icon.svg', '/icons/icon-large.svg', '/icons/icon-192.png', '/icons/apple-touch-icon.png', ...GLYPHS];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    // The page's own scripts and styles, read from the built index.html.
    let assets = [];
    try {
      const html = await (await fetch('/', { cache: 'no-store' })).text();
      assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    } catch { /* offline install: runtime caching fills in */ }
    await Promise.all([...STATIC, ...assets].map((u) => cache.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if ((k.startsWith('corduroy-shell-') && k !== SHELL) || (k.startsWith('corduroy-data-') && k !== DATA)) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

// ---------------------------------------------------------------- package cache

async function cachePackage(manifest) {
  const resortId = manifest?.resort?.id;
  const version = manifest?.version ?? manifest?.resort?.package_version;
  if (!resortId || !version || !manifest.files) return { done: false };
  const name = `${PKG_PREFIX}${resortId}-${version}`;
  const cache = await caches.open(name);
  const urls = Object.values(manifest.files).filter(Boolean).map((f) => new URL(f.url, self.location.origin).href);
  urls.push(new URL(`/api/resorts/${resortId}/package`, self.location.origin).href);
  let fetched = 0;
  for (const u of urls) {
    if (await cache.match(u)) continue;
    try {
      const res = await fetch(u, { cache: 'no-store' });
      if (res.status === 200) { await cache.put(u, res); fetched++; }
    } catch { return { done: false }; }
  }
  // Older versions of this resort's package are no longer needed.
  for (const k of await caches.keys()) {
    if (k.startsWith(`${PKG_PREFIX}${resortId}-`) && k !== name) await caches.delete(k);
  }
  return { done: true, fetched };
}

async function matchPackage(request) {
  for (const k of await caches.keys()) {
    if (!k.startsWith(PKG_PREFIX)) continue;
    const hit = await (await caches.open(k)).match(request.url);
    if (hit) return hit;
  }
  return null;
}

async function rangeFrom(cached, rangeHeader) {
  const m = /bytes=(\d+)-(\d*)/.exec(rangeHeader || '');
  const blob = await cached.blob();
  if (!m) return new Response(blob, { status: 200, headers: { 'Content-Type': cached.headers.get('Content-Type') || 'application/octet-stream', 'Content-Length': String(blob.size), 'Accept-Ranges': 'bytes' } });
  const start = Number(m[1]);
  const end = Math.min(m[2] ? Number(m[2]) : blob.size - 1, blob.size - 1);
  if (start >= blob.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${blob.size}` } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': cached.headers.get('Content-Type') || 'application/octet-stream',
      'Content-Range': `bytes ${start}-${end}/${blob.size}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    },
  });
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg?.type === 'cache-urls' && Array.isArray(msg.urls)) {
    // Files the page loaded before this worker was in charge (map code, font).
    event.waitUntil?.(caches.open(SHELL).then(async (cache) => {
      for (const u of msg.urls) {
        const url = new URL(u, self.location.origin);
        if (url.origin !== self.location.origin || !/^\/(assets|glyphs|icons)\//.test(url.pathname)) continue;
        if (!(await cache.match(url.href))) await cache.add(url.href).catch(() => {});
      }
    }));
  }
  if (msg?.type === 'cache-package') {
    const job = cachePackage(msg.manifest).then((r) => {
      event.source?.postMessage({ type: 'package-cached', ...r, version: msg.manifest?.version });
    });
    event.waitUntil?.(job);
  }
});

// ---------------------------------------------------------------- fetch

async function networkFirst(request, cacheName) {
  try {
    const res = await fetch(request);
    if (res.ok) (await caches.open(cacheName)).put(request, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    const hit = await caches.match(request);
    if (hit) return hit;
    throw e;
  }
}

async function cacheFirst(request) {
  const hit = await caches.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) (await caches.open(SHELL)).put(request, res.clone()).catch(() => {});
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (p === '/api/stream' || p === '/sw.js' || p === '/corduroy.apk') return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && p === '/') (await caches.open(SHELL)).put('/', res.clone()).catch(() => {});
        return res;
      } catch {
        return (await caches.match('/')) || Response.error();
      }
    })());
    return;
  }
  if (p.startsWith('/packages/')) {
    event.respondWith((async () => {
      const hit = await matchPackage(req);
      if (hit) return rangeFrom(hit, req.headers.get('Range'));
      return fetch(req);
    })());
    return;
  }
  if (req.destination === 'image' && !/original/.test(p)) {
    // Photo previews and avatars: show the last copy at once, refresh behind.
    event.respondWith((async () => {
      const cache = await caches.open(DATA);
      const hit = await cache.match(req);
      const fresh = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()).catch(() => {}); return res; });
      if (hit) { event.waitUntil(fresh.catch(() => {})); return hit; }
      return fresh;
    })());
    return;
  }
  if (p.startsWith('/assets/') || p.startsWith('/glyphs/') || p.startsWith('/icons/')) {
    event.respondWith(cacheFirst(req));
    return;
  }
  if (/^\/api\/resorts\/[^/]+\/package$/.test(p)) {
    event.respondWith((async () => {
      try { return await networkFirst(req, DATA); } catch {
        return (await matchPackage(req)) || Response.error();
      }
    })());
    return;
  }
  if (p === '/api/trips' || p === '/api/group' || p === '/api/me' || p === '/api/messages' || (/^\/api\/trips\/[^/]+\/days\/[^/]+$/.test(p) && !url.searchParams.has('since'))) {
    event.respondWith(networkFirst(req, DATA));
  }
});

// ---------------------------------------------------------------- push

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'Corduroy';
  const options = {
    body: data.body || 'New message',
    tag: data.tag || 'corduroy-chat',
    renotify: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: data.url || '/?chat=1' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) { await w.focus(); w.postMessage({ type: 'open-chat' }); return; }
    }
    await self.clients.openWindow(target);
  })());
});
