// Trip Mode offline helper. Served at /budget/trip-sw.js and registered by the Trip page with
// scope /budget/trip, so it only ever sees the Trip page and what that page loads. Every
// other page of the site never talks to it.
//   - Opening the Trip page: the network first; with no signal, the copy saved last time.
//   - The page's script files (/budget/assets/<hash>.js): saved once, never change.
//   - Everything else (the API, saves): straight to the network. Unsaved entries wait in
//     the page's own queue and send when the signal comes back.
const CACHE = "bx-trip-v1";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("bx-trip-") && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

function tripPagePath(url) {
  return /\/trip\/?$/.test(url.pathname);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === "navigate" && tripPagePath(url)) {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && res.type === "basic") {
          const cache = await caches.open(CACHE);
          await cache.put("trip-page", res.clone());
        }
        return res;
      } catch (e) {
        const cache = await caches.open(CACHE);
        const hit = await cache.match("trip-page");
        if (hit) return hit;
        return new Response("<!doctype html><meta name=viewport content='width=device-width'><p style='font:16px sans-serif;padding:24px'>No signal, and Trip Mode has not been opened online on this phone yet.</p>", { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
    })());
    return;
  }
  if (/\/assets\/[^/]+\.js$/.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && res.type === "basic") await cache.put(req, res.clone());
      return res;
    })());
  }
});
