// Precache only this build's static shell. Vault traffic always goes directly to sync-client's server.
const scope = self.registration.scope;
const prefix = "vaultlink-shell/" + scope + "/";
const cacheName = prefix + "__BUILD__";
const absolute = (name) => new URL(name, scope).href;
const required = __REQUIRED__.map(absolute);
const optional = __OPTIONAL__;
const extras = optional
    .filter((name) => !name.startsWith("syntax."))
    .map(absolute);
const syntax = new Set(
    optional.filter((name) => name.startsWith("syntax.")).map(absolute)
);
const assets = new Set([...required, ...extras]);
const shell = new URL("index.html", scope).href;

self.addEventListener("install", (event) => {
    event.waitUntil(
        (async () => {
            const cache = await caches.open(cacheName);
            const request = (url) => new Request(url, { cache: "no-cache" });

            await cache.addAll(
                required.map((url) => (url === shell ? request(url) : url))
            );

            await Promise.allSettled(
                extras.map((url) => cache.add(request(url)))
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

    if (!isHome && !assets.has(url.href) && !syntax.has(url.href)) return;

    event.respondWith(
        (async () => {
            const cache = await caches.open(cacheName);
            const cached = await cache.match(isHome ? shell : url.href);

            if (cached) return cached;

            const response = await fetch(req);

            // A full cache must not prevent a highlighter from loading.
            if (syntax.has(url.href) && response.ok) {
                event.waitUntil(
                    cache.put(req, response.clone()).catch(() => {})
                );
            }

            return response;
        })()
    );
});
