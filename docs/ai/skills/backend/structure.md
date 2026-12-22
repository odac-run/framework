---
name: backend-structure-services-skill
description: ODAC project organization rules for directory structure, service classes, and request-scoped architecture.
metadata:
  tags: backend, structure, services, architecture, request-scope, organization
---

# Backend Structure & Services Skill

ODAC follows a strictly organized directory structure and focuses on request-scoped architecture. This skill explains how to organize code and use Service Classes.

## Architectural Approach
ODAC uses a request-scoped container. Most logic should be encapsulated in Service Classes (`class/`) which are automatically instantiated and attached to the `Odac` instance for every request.

## Core Rules
1.  **Directory Mapping**:
    -   `route/`: URL definitions using `Odac.Route`.
    -   `controller/`: Request handling logic (Input -> Response).
    -   `class/`: Reusable business logic (Service Classes).
    -   `view/`: HTML/Template files.
    -   `middleware/`: Request interceptors.
    -   `hook/`: Framework lifecycle hooks. Only `hook/auth.js` exists (`beforeLogin`, `login`, `loginFailed`); see the authentication skill. Never register framework listeners from route files.
    -   `lang/`: Translation JSON files (source files, commit them; `lang.path` in `odac.json` moves the directory). `storage/` is runtime data and git-ignored; never put translations there.
2.  **Service Classes**:
    -   Place classes in the `class/` directory.
    -   They are automatically instantiated and attached to `Odac` as `Odac.ClassName`.
    -   They are **Request Scoped** (new instance per request).
    -   The loader only scans the **top level** of `class/` — it does **not** recurse into subfolders. A file like `class/billing/Invoice.js` will not be auto-loaded.
3.  **Dependency Injection**: Services receive the framework instance (`Odac`) in their constructor.

## Reference Patterns

### 1. Defining a Service Class (Recommended)
```javascript
// class/User.js
class User {
  constructor(Odac) {
    this.Odac = Odac;
  }

  async getProfile(id) {
    // Access database or auth via this.Odac
    return await this.Odac.DB.table('users').where('id', id).first();
  }
}
module.exports = User;
```

### 2. Using a Service in a Controller
```javascript
// controller/User.js
class User {
  async show(Odac) {
    // Service is automatically available as Odac.User
    const profile = await Odac.User.getProfile(await Odac.request('id'));
    
    return Odac.View.make('user.profile', { profile });
  }
}
module.exports = User;
```

## Best Practices
-   **Context Awareness**: Use `this.Odac` inside service classes to access the specific request's state (current user, session, etc.).
-   **Naming**: If a class name conflicts with core services (like `Mail`), it is placed under `Odac.App` (e.g., `Odac.App.Mail`).
-   **Separation**: Keep controllers focused on request/response; move all data processing and business logic to the `class/` directory.
-   **Splitting large services**: Since subfolders aren't scanned, keep the loadable class file at the root of `class/` and `require()` submodules from a subfolder inside it (plain Node.js `require`, not auto-loading) — e.g. `class/Billing.js` requiring `./billing/invoiceHelpers.js`.

## Development: Hot Reload and Live Reload
-   In debug mode (`NODE_ENV` not `production`, i.e. `odac dev`), saved route, controller, class, middleware and hook files reload at once without a restart (a 5 s poll backs up file systems where `fs.watch` is silent). A file that fails to load (half-saved) keeps its previous version and logs the error; the next save retries. A route file that throws also keeps its cron jobs. Saves caught in progress never take routes or hooks away: a file momentarily missing (editor atomic save) is skipped without ending the reload cycle, a file found empty within 1 s of its last write keeps the previous module (an empty file older than that is loaded as written), and a route file that changed while it loaded keeps the routes the load did not register until the next cycle. A class or middleware that failed is also retried every cycle (logged again only when the error changes), so adding or fixing a module it requires loads it without saving the file itself.
-   Open tabs update themselves on save: CSS output is swapped in place, a saved part view (`view/<part>/…`) re-renders only that part, shared views and server code re-render every part, skeletons and `public/**/*.js` reload the page. The stream is `/_odac/dev` (SSE), marked on `<html>` with `data-odac-dev="<n>"`, the number of the last update when the page was rendered; both exist only in debug mode, which `"debug": true` in `odac.json` also turns on under `odac start`: never set it in production config. On connect the page sends that number and receives the updates it missed while loading (e.g. Tailwind output that landed after a reload began); a page from an earlier server process or more than 32 updates behind reloads.
-   Never add a live-reload library, browser-sync, nodemon or a custom file watcher to an ODAC app, and never hand-write an `EventSource` to `/_odac/dev`. Do not define a route at `/_odac/dev`.
-   Only top-level `class/` files are reloaded; a submodule a class `require()`s from a subfolder stays cached until restart.

## Development: Error Overlay
-   Under `odac dev` errors open in the browser with file, line and code: failed pages, AJAX/form/API/WebSocket errors, files that do not load, a missing controller (with the route line that names it), `view/css` and `view/js` compile errors, unhandled rejections, worker crashes and browser JavaScript errors (badge first, original `view/js` line). It closes when the file is fixed.
-   It needs all three: the `odac dev` command, `NODE_ENV` not `production`, and `debug`. `odac start` and `node index.js` never send error details, whatever the config says.
-   Never add an error page, middleware or `catch` that prints `error.message`, a stack or a file path to the response, not even behind a debug check. Let the error be thrown: development shows it, production answers a plain 500 and logs it.
-   An error your code catches and swallows is invisible to the overlay. Do not wrap a controller in `try/catch` only to return a generic message. Cron errors and startup failures (port, migration) stay in the terminal.
-   Never expose `odac dev` publicly (domain, tunnel, published port, production container command): it shows source code and paths to everyone. Do not set `ODAC_DEV` yourself, link to `/_odac/dev/overlay.js` or define routes under `/_odac/`.
-   Error messages are shown as they are; never put secrets in one.

## Runtime: TCP Port and Proxy Socket
-   The app always listens on its TCP port (`PORT`, default `1071`). On an ODAC server, bridge apps also get `ODAC_PROXY_SOCKET` (e.g. `/odac-proxy/http.sock`); the framework then serves the same app on that unix socket too. The server sets it automatically; never set or hard-code it in app code, and never open your own listener for it.
-   TCP remains the fallback: a socket that cannot be created is logged and the app keeps serving TCP. Operators disable sockets server-wide with `ODAC_BACKEND_SOCKETS=off`. Under ODAC (`ODAC_APP=true`) the primary prints `⚡ Turbo Mode` once when the socket is live; its absence means the app is on TCP only. Graceful shutdown removes the socket file only if nothing still answers on it, so an instance that already took over the path keeps serving.
-   Requests on the socket are trusted proxy traffic, so `Odac.Request.ip` and `Odac.Request.ssl` are the visitor's values exactly as over TCP. Use them; do not read `req.socket.remoteAddress`, which is empty on a unix socket.
-   The server also sets `ODAC_PROXY_KEY`, the secret the proxy signs `X-Odac-Connection-*` with. Never log it, copy it into config or set it yourself.
-   The server also sets `ODAC_APP=true`. Without it (standalone, own nginx, Docker published port) and without `request.trustedProxies`, no peer is trusted and `X-Odac-Connection-*` are ignored. Behind your own proxy, list it in `trustedProxies`; never re-enable trust by setting `ODAC_APP` yourself.

## Runtime: Production Memory Cache
-   With `debug` off (`odac start`), views, components and skeletons are compiled on first use and kept in memory until restart. `.css`, `.js` and `.mjs` files under `public/` are served from a per-worker memory cache (5 MB per file, 32 MB in total, least recently used dropped first). Each request checks the file with one `stat()`, so replacing or deleting an asset needs no restart; changing a view does.
-   Never write a route, middleware or in-memory map to cache or serve files from `public/`, and never read CSS/JS into memory yourself. There is no option to set.
-   Never compress responses in the app (`zlib`, a `Content-Encoding` header, pre-built `.gz`/`.br` files). The ODAC Proxy compresses, and it does not cache a response that already carries `Content-Encoding`. Behind another proxy, enable compression there.
-   Files in `public/` are served unmodified. Put styles and scripts that should be minified in `view/css/` and `view/js/`; `odac build` writes the minified output to `public/assets/`.
