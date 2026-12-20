// Precache only this build's static shell. Vault traffic always goes directly to sync-client's server.
const scope = self.registration.scope;
const prefix = "vaultlink-shell/" + scope + "/";
const cacheName = prefix + "__BUILD__";
const assets = __ASSETS__.map((name) => new URL(name, scope).href);
const shell = new URL("index.html", scope).href;

self.addEventListener("install", (event) => {
    event.waitUntil(
        (async () => {
            const cache = await caches.open(cacheName);
            const required = assets.filter((url) =>
                /\.(?:js|css|html)$/u.test(new URL(url).pathname)
            );
            const request = (url) => new Request(url, { cache: "reload" });

            await cache.addAll(required.map(request));

            await Promise.allSettled(
                assets
                    .filter((url) => !required.includes(url))
                    .map((url) => cache.add(request(url)))
            );
        })()
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        (async () => {
            for (const name of await caches.keys()) {
                if (name.startsWith(prefix) && name !== cacheName)
                    await caches.delete(name);
            }

            await self.clients.claim();
        })()
    );
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET" || req.headers.has("Authorization")) return;

    const url = new URL(req.url);

    // SVG fragments such as logo.svg#mark share the cached file.
    url.hash = "";

    const isHome =
        req.mode === "navigate" &&
        (url.origin + url.pathname === scope ||
            url.origin + url.pathname === shell);

    if (!isHome && !assets.includes(url.href)) return;

    event.respondWith(
        caches
            .open(cacheName)
            .then(
                async (cache) =>
                    (await cache.match(isHome ? shell : url.href)) ?? fetch(req)
            )
    );
});
