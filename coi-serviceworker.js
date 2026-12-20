/* Makes the page "cross-origin isolated" on static hosts that cannot send custom HTTP headers
   (such as GitHub Pages). The engine needs this to use threads (SharedArrayBuffer). */
if (typeof window === 'undefined') {
  // ---- service worker side: add the two headers to every response
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
  self.addEventListener('fetch', (e) => {
    const r = e.request;
    if (r.cache === 'only-if-cached' && r.mode !== 'same-origin') return;
    e.respondWith(
      fetch(r).then((res) => {
        if (res.status === 0) return res;
        const h = new Headers(res.headers);
        h.set('Cross-Origin-Embedder-Policy', 'require-corp');
        h.set('Cross-Origin-Opener-Policy', 'same-origin');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
      }).catch((err) => console.error(err))
    );
  });
} else {
  // ---- page side: register the worker, reload once so the headers apply
  (async () => {
    if (window.crossOriginIsolated) return;
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.register(document.currentScript.src);
      if (reg.active && !navigator.serviceWorker.controller) window.location.reload();
      reg.addEventListener('updatefound', () => window.location.reload());
    } catch (err) {
      console.error('coi-serviceworker failed', err);
    }
  })();
}
