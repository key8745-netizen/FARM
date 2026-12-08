// 農務小幫手 Service Worker — 網路優先、離線備援
//
// 舊版用「快取優先」導致更新看不到；這版反過來：
// - 有網路：一律抓最新版，順便更新快取 → 部署後重新整理就看到新版
// - 沒網路或網路太慢（山上溫室）：改用上次存下的版本，App 照樣打得開
// - /.netlify/functions/*（行情、天氣、AI）與 Firestore 不快取，永遠走網路
const CACHE = "farm-v1";
const NET_TIMEOUT_MS = 4000;
const PRECACHE = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(PRECACHE)).catch(() => {}).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function cacheable(req) {
  if (req.method !== "GET") return false;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) return !url.pathname.startsWith("/.netlify/");
  // Firebase SDK 與 Google logo：離線時登入畫面仍需要
  return url.hostname === "www.gstatic.com";
}

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const net = fetch(req).then((res) => {
    if (res && (res.ok || res.type === "opaque")) cache.put(req, res.clone()).catch(() => {});
    return res;
  });
  const timeout = new Promise((resolve) => setTimeout(resolve, NET_TIMEOUT_MS, null));
  try {
    const res = await Promise.race([net, timeout]);
    if (res) return res;
  } catch (_) { /* 離線 → 用快取 */ }
  const hit = await cache.match(req, { ignoreSearch: req.mode === "navigate" })
    || (req.mode === "navigate" ? await cache.match("./index.html") : null);
  if (hit) return hit;
  return net; // 沒快取就等網路（可能失敗）
}

self.addEventListener("fetch", (e) => {
  if (!cacheable(e.request)) return;
  e.respondWith(networkFirst(e.request));
});
