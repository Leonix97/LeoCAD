// Service worker de LeoCat: funciona sin conexión y recibe archivos compartidos
const VERSION = '42ed98448f';
const CACHE = 'leocat-' + VERSION;
const FILES = ["./","app.js","chunks/chunk-XMQKAWCD.js","chunks/dxfexport-VK5KJDEV.js","icons/favicon-64.png","icons/icon-192.png","icons/icon-512.png","icons/maskable-192.png","icons/maskable-512.png","index.html","manifest.webmanifest","wasm/libredwg-web.wasm","worker.js"];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('leocat-') && k !== CACHE && k !== 'leocat-share') await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        const f = form.get('file');
        if (f && typeof f !== 'string') {
          const c = await caches.open('leocat-share');
          await c.put('shared-file', new Response(f, { headers: { 'X-Name': encodeURIComponent(f.name || 'compartido.dwg') } }));
        }
      } catch (err) { /* sin archivo */ }
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const hit = await c.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const r = await fetch(e.request);
      return r;
    } catch (err) {
      if (e.request.mode === 'navigate') return (await c.match('./')) || Response.error();
      throw err;
    }
  })());
});
