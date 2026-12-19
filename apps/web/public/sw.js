/*
 * sw.js:imtree 的 Service Worker —— **只缓存静态壳,绝不缓存 API**。
 *
 * 为什么这样划:消息与文件是"服务端为准"的数据,缓存会导致用户看到旧消息、旧配额,
 * 甚至以为发出去的消息还在。所以:
 *   - /v1、/files、/ws 一律 network-only(SW 直接放过);
 *   - 导航请求 network-first,断网时回退到缓存的壳(离线也能打开,数据由 IndexedDB 供);
 *   - 带内容哈希的 /assets/* 走 cache-first(文件名变了就是新资源,永不脏)。
 */
const VERSION = "imtree-v2";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      await cache.addAll(SHELL);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

/** 这些路径永远直连网络(数据面)。 */
function isApi(url) {
  const p = url.pathname;
  return (
    p.startsWith("/v1") ||
    p.startsWith("/files") ||
    p.startsWith("/ws") ||
    p.startsWith("/proxy") ||
    p === "/s" ||
    p.startsWith("/s/") ||
    p.startsWith("/__shell") ||
    p === "/healthz"
  );
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 跨域一律不接管
  if (isApi(url)) return; // 数据面:network-only

  // 导航:先网络,断网回退缓存的壳
  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req);
          const ct = (fresh.headers.get("content-type") || "").toLowerCase();
          const isShellPath = url.pathname === "/" || url.pathname === "/index.html";
          if (fresh.ok && fresh.status === 200 && !fresh.redirected && ct.includes("text/html") && isShellPath) {
            const cache = await caches.open(VERSION);
            cache.put("/index.html", fresh.clone());
          }
          return fresh;
        } catch {
          const cache = await caches.open(VERSION);
          return (await cache.match("/index.html")) ?? (await cache.match("/")) ?? Response.error();
        }
      })(),
    );
    return;
  }

  // 静态资源:cache-first(带哈希,不会脏)
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(VERSION);
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      })(),
    );
  }
});
