## 🚀 CLI Commands & Deployment

ODAC comes with a powerful CLI to manage your project's lifecycle, from development to production.

### Development Mode (`dev`)

Start the development server with **hot-reloading** and **automatic Tailwind CSS compilation**:

```bash
# Using npm script
npm run dev

# Using ODAC directly
npx odac dev
```

**What it does:**
- Starts the Node.js server (default port `1071`).
- **Zero-Config Tailwind:** Automatically watches and compiles your classes.
- **Watch Mode:** Recompiles CSS instantly when you change files.
- **Hot reload:** Routes, controllers, classes, middleware and hooks are reloaded as soon as you save them, without a restart.
- **Live reload:** Open browser tabs update themselves when you save (see below).
- **Error overlay:** Errors appear in the browser with the file, the line and the code around it (see below).

> ⚠️ **Never expose `odac dev` to the internet.** It shows error messages, file paths and parts of your source code to anyone who can open a page, and it writes source maps with your original scripts to `public/`. The server listens on every network interface, so on a shared network use a firewall, and do not point a public domain or tunnel at it. Run `odac build` and `odac start` for anything other people can reach.

### Live Reload in the Browser

In debug mode (any run where `NODE_ENV` is not `production`), every page rendered from a skeleton listens for your saves and updates itself. Nothing needs to be configured. The page does the least it has to:

| You save | The open page |
|----------|---------------|
| A stylesheet (Tailwind output in `public/**/*.css`) | Swaps the stylesheet in place. No reload; scroll, form input and state stay. |
| A part's view (`view/content/…`, `view/header/…`, …) | Re-renders **only that part** through AJAX navigation. Other parts stay untouched. |
| A shared view (`view/components/…`, a file directly in `view/`) | Re-renders every part of the page. |
| A route, controller, class, middleware or hook | Reloads the code on the server first, then re-renders every part. |
| A skeleton (`skeleton/…`) | Reloads the page. |
| A compiled script (`public/**/*.js`) or another public file | Reloads the page. |

Part refreshes keep the scroll position and do not add a history entry. `Odac.action({load})` and `page` handlers run again after a refresh, as they do after every navigation, so write them to run more than once. A page without navigable parts reloads instead. If the server restarts, open tabs reload once it is back.

`view/css/`, `view/js/` and `view/mail/` are not watched directly: their compiled output in `public/` is (mail templates are not shown in pages). Saved language files appear on the next navigation.

**How it works:** the server watches the project with `fs.watch` and pushes each change to open tabs over a Server-Sent Events stream at `/_odac/dev`. Bursts of saves within 100 ms become one update. Only part names and public stylesheet URLs are sent, never server file paths. Updates are numbered and each page is rendered with the current number (`data-odac-dev="<n>"`), so changes saved while a page was still loading — a stylesheet Tailwind finishes writing just after the page reloaded, for example — are sent to it as soon as it connects instead of being lost. A page more than 32 updates behind, or one served before the server restarted, reloads. The stream and the `data-odac-dev` marker on `<html>` exist only in debug mode; production (`odac start`) has neither, and the route is not registered. Setting `"debug": true` in `odac.json` turns both on under `odac start` too, so leave it out of production configuration.

Where `fs.watch` reports nothing (some network or VM mounts), the server still picks up code changes within 5 seconds, but the browser is not notified; refresh it yourself.

A file that fails to load, such as a half-saved edit, keeps its previous version and its error is logged; a route file that fails also keeps its cron jobs. Reloads never act on a save still in progress: a file your editor briefly removes while saving (atomic save) is picked up on the next cycle without disturbing the others, a file found empty within a second of being written keeps its previous version until the content lands (a file you leave empty is loaded as such), and a route file that changes while it loads keeps its existing routes until the finished file is loaded. A class or middleware that failed is retried every 5 seconds, so adding a module it was missing loads it without saving the file again; the same error is logged only once.

### Error Overlay in the Browser

Under `odac dev`, an error opens a layer over the page with its message, file, line, source code and stack trace. Close it with the button or Esc; a badge in the corner opens it again. Nothing needs to be configured.

| What fails | What you see |
|------------|--------------|
| A controller, middleware, class or view while a page loads | The page answers `500` as usual, with the error on top. Your own `error(500, …)` page stays visible underneath. |
| An AJAX request, form, API call or WebSocket handler | The response does not change. The error opens in the tab that sent the request, or in every open tab when that is unknown. |
| A route, controller, class, middleware or hook file that does not load | The error stays until the file is fixed. A page that is missing because of it answers `404` and shows the reason, also when the controller file does not exist. |
| A stylesheet in `view/css/` or a script in `view/js/` that does not compile | The error stays until it compiles again. |
| An unhandled promise rejection, or an error that restarts the server | The error is shown once, in the open tabs or as soon as they reconnect. |
| JavaScript in the browser | Only the badge appears, since the page usually still works. Click it to see the original line in `view/js/`, not the compiled one. |

Fix the file and save: the layer closes by itself, and a page that failed loads again.

- **Still only in the terminal:** cron job errors, an error your own code catches, and anything that keeps the server from starting (a taken port, a failed migration).
- **No line for some errors:** Tailwind does not say where an unknown `@variant` or a failing plugin is, so only the stylesheet is named. Code written directly in a `<script>` tag shows the page and line without the source.
- **Not shown:** errors of browser extensions, and of scripts from other sites that your code did not call.
- **Your configuration is not quoted:** source code is read only from script, HTML and CSS files inside the project, never from `.env`, `odac.json` or `node_modules`. An error *message* is shown as it is, so do not put secrets in one.

**Never in production.** The overlay needs all three: the `odac dev` command, `NODE_ENV` other than `production`, and debug mode. `odac start` therefore never sends error details, whatever `odac.json` or the environment says, and neither does `node index.js`. There, errors go to the log only.

### Production Build (`build`)

Prepare your application for production deployment. This command compiles and modifies your assets for optimal performance.

```bash
# Using npm script
npm run build

# Using ODAC directly
npx odac build
```

**What it does:**
- **Compiles CSS:** Generates the final `public/assets/css/app.css`.
- **Minification:** Compresses the CSS to reduce file size.
- **Removes development source maps:** Deletes the `.js.map` files `odac dev` left in `public/assets/js/`, which contain your original source code. Source maps you put there yourself are kept, and with [`js.sourcemap`](../07-views/12-scripts-and-typescript.md#configuration-optional) on, new ones are written.
- **One-off Run:** Runs once and exits. Does not start a server.

### Production Server (`start`)

Start the application in **production mode**. This is the command you should run on your server or hosting platform.

```bash
# Using npm script
npm start

# Using ODAC directly
npx odac start
```

**What it does:**
- Sets `NODE_ENV=production`.
- Starts the Node.js server.
- **No Overhead:** Does not run Tailwind watchers or dev tools. Simplicity and performance focused.
- **Served From Memory:** Views, components and skeletons are compiled on first use and kept in memory; restart the app to pick up a changed one. The CSS and JS in `public/` are served from memory too, and a changed file is picked up without a restart (see [Serving `public/`](../02-structure/01-typical-project-layout.md#serving-public)).

### Package.json Scripts

When you create a new ODAC project, your `package.json` comes pre-configured with these scripts:

```json
{
  "scripts": {
    "dev": "odac dev",
    "build": "odac build",
    "start": "odac start"
  }
}
```

- `npm run dev` - Your daily development command.
- `npm run build` - Run this before deploying (e.g., in CI/CD).
- `npm start` - The command that runs your live website.

### Running Behind the ODAC Proxy

On an ODAC server, the ODAC Proxy forwards visitors to your app. For apps on a bridge network the server also gives the app a private unix socket and tells it where to listen through an environment variable:

| Variable | Set by | Meaning |
|----------|--------|---------|
| `ODAC_APP` | ODAC server, automatically | `true` for every app the ODAC server runs. Decides the default `request.trustedProxies` (see below). |
| `ODAC_PROXY_SOCKET` | ODAC server, automatically | Absolute path of a unix socket (e.g. `/odac-proxy/http.sock`) the app should serve in addition to its TCP port. |
| `ODAC_PROXY_KEY` | ODAC server, automatically | Secret the proxy signs `X-Odac-Connection-*` with, so the app can tell the proxy from anything else reaching its TCP port. |

When `ODAC_PROXY_SOCKET` is set, the framework listens on that path as well as on the TCP port, with the same routes, middleware and WebSocket handling. Nothing in your app changes. The proxy prefers the socket because it skips the TCP stack between proxy and app.

- **Compression is the proxy's job.** The ODAC Proxy compresses responses (zstd, Brotli or gzip) and keeps popular assets in its own memory cache. The app sends CSS and JS uncompressed on purpose: the proxy does not cache a response that already has a `Content-Encoding`. Behind another proxy, or with none, enable compression there.
- **TCP stays the fallback.** The TCP port is always opened. If the socket cannot be created (bad path, read-only directory, another process already serving it), the error is logged and the app keeps serving on TCP; the proxy falls back to TCP for any request it cannot send over the socket.
- **You can see it.** When the socket is up on an ODAC server, the app prints `⚡ Turbo Mode ODAC Proxy → unix socket, TCP stack bypassed.` once at startup. No banner means the app is serving TCP only.
- **Stale files are handled.** A restarted container keeps the old socket file. The primary process removes it before the workers start, but only if nothing is listening on it. A symlink at the path is removed as a link and never followed; any other kind of file is left alone and the app serves TCP only.
- **Shutdown cleans up.** A graceful stop closes both listeners and removes the socket file. A socket that still answers once every worker has stopped belongs to another process (for example, a new instance already serving the same path) and is left alone.
- **Trust.** A connection on the socket is the ODAC Proxy by construction, so its `X-Odac-Connection-*` headers are always honoured, regardless of `request.trustedProxies`. Over TCP they are honoured when the proxy's signature checks out against `ODAC_PROXY_KEY`; an app with no key falls back to trusting private peers under ODAC and nobody otherwise (see [Client IP behind a proxy](../06-request-and-response/01-the-request-object-what-is-the-user-asking-for.md#client-ip-behind-a-proxy)).
- **Turning it off.** Without the variable the app serves TCP only, exactly as before. Operators can disable the socket for every app on a server with `ODAC_BACKEND_SOCKETS=off` in the ODAC server's environment; the variable is then not set for apps.

You do not need to set any of these variables yourself. Outside an ODAC server (local development, other hosting) leave them unset.
