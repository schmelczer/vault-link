// Precache only this build's static shell. Vault traffic always goes directly to sync-client's server.
const scope = self.registration.scope;
const prefix = "vaultlink-shell/" + scope + "/";
const cacheName = prefix + "__BUILD__";
const assets = __ASSETS__.map((name) => new URL(name, scope).href);
const shell = new URL("index.html", scope).href;
self.addEventListener("install", (event) => {
    event.waitUntil(
        caches
            .open(cacheName)
            .then((cache) =>
                cache.addAll(assets.map((url) => new Request(url, { cache: "reload" })))
            )
    );
});
self.addEventListener("activate", (event) => {
    event.waitUntil(
        (async () => {
            for (const name of await caches.keys()) {
                if (name.startsWith(prefix) && name !== cacheName) await caches.delete(name);
            }
            await self.clients.claim();
        })()
    );
});
self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET" || req.headers.has("Authorization")) return;
    const url = new URL(req.url);
    const isHome =
        req.mode === "navigate" &&
        (url.origin + url.pathname === scope || url.origin + url.pathname === shell);
    if (!isHome && !assets.includes(url.href)) return;
    event.respondWith(
        caches
            .open(cacheName)
            .then(async (cache) => (await cache.match(isHome ? shell : url.href)) ?? fetch(req))
    );
});
