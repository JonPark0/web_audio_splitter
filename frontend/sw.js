/*
 * Service worker: keeps the app shell (HTML, JS, CSS, fonts, icons) so the
 * installed app opens even when the server can't be reached. It never touches
 * /api: uploads, streamed audio (Range) and job data always go to the server.
 *
 * vite.config.js fills in the two constants at build time. Each build has its
 * own cache, filled once at install and never written to afterwards, so the
 * cached page and the chunks it loads always belong together. There is no
 * skipWaiting on purpose: open tabs keep their old chunks until they close.
 * They still get a new version right away, because pages come from the network
 * first and its new chunks simply aren't in the old cache.
 */
const CACHE = 'shell-__VERSION__';
const FILES = __FILES__;
const PAGE = '/index.html';
// A server that is switched off often doesn't refuse, it just never answers.
const PAGE_TIMEOUT_MS = 5000;

self.addEventListener('install', (event) => {
  // no-cache: revalidate, so a stale HTTP cache can't end up in a new build's shell
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((url) => new Request(url, { cache: 'no-cache' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('shell-') && k !== CACHE).map((k) => caches.delete(k))))
  );
});

async function page(request) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PAGE_TIMEOUT_MS);
  try {
    return await fetch(request, { signal: abort.signal });
  } catch (err) {
    const cached = await caches.match(PAGE, { cacheName: CACHE });
    if (cached) return cached;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function file(request) {
  return (await caches.match(request.url, { cacheName: CACHE })) || fetch(request);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Routes live in the hash, so the app is only ever at "/". Any other
  // navigation (a download under /api, say) is left to the browser.
  if (request.mode === 'navigate') {
    if (url.pathname === '/' || url.pathname === PAGE) event.respondWith(page(request));
  } else if (!url.search && FILES.includes(url.pathname)) {
    event.respondWith(file(request));
  }
});
