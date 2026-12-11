// Keeps the page, styles and script on the device so the app opens at once, then
// updates them in the background for next time. Replies from /api/ are never stored,
// so bills, names and photos do not stay on the phone.
const CACHE = 'shell';
const SHELL = ['/', '/app.js', '/style.css'];

// All three are replaced together, so an old page never runs with a new script.
async function update() {
  const replies = await Promise.all(SHELL.map((path) => fetch(path, { cache: 'no-cache' })));
  if (replies.some((r) => !r.ok || r.redirected)) return;
  const cache = await caches.open(CACHE);
  await Promise.all(replies.map((r, i) => cache.put(SHELL[i], r)));
}

self.addEventListener('install', (event) => event.waitUntil(update().then(() => self.skipWaiting())));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || !SHELL.includes(url.pathname)) return;
  event.respondWith(caches.open(CACHE).then((c) => c.match(url.pathname)).then((saved) => saved ?? fetch(event.request)));
  if (event.request.mode === 'navigate') event.waitUntil(update().catch(() => {}));
});
