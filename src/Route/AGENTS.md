# Static Assets

Also covers the static file handling in `src/Route.js`.

- **Asset Cache (`src/Route/AssetCache.js`):** In production every worker serves `.css`, `.js` and `.mjs` from `public/` out of a bounded LRU, on TCP and on the proxy socket alike. It has no config option.
- **One `stat()` Per Request:** Never replace the per-request freshness check with a time-based one. A new `?v=` URL requested right after a deploy could be answered with the old content and stay in browsers for a year (`immutable`). Files changed within the last 2 seconds are not cached, because timestamps cannot tell two writes in one clock tick apart.
- **No Compression in the App:** The ODAC Proxy compresses (zstd, br, gzip) and refuses to cache a response that carries `Content-Encoding`, so compressing here would disable its asset cache.
- **No Minification at Runtime:** `odac build` already minifies `view/css` and `view/js`. Hand-written `public/` files are served unmodified, since changing them would break `integrity` hashes.
