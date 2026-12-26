# ODAC Framework

Zero-config Node.js web framework, published to npm as `odac`. This repository is public.

Priorities, in order: security (safe defaults, validated input, escaped output), zero-config (every option has a working default), performance.

## Commands
- `npm run lint` and `npm test` must pass before a task is done.
- Work branches from `dev`; `main` only receives releases.
- Conventional Commits are required, the release is built from them. Only `major:` and `minor:` raise those version numbers; every other type is a patch.

## Area rules
Read the matching file before changing the code it covers, including the files that sit outside its directory:

| Changing | Read |
|---|---|
| `src/View.js`, `src/View/` | `src/View/AGENTS.md` |
| `src/Route.js` (static files), `src/Route/` | `src/Route/AGENTS.md` |
| `src/Server.js`, `src/Server/`, `src/Request/TrustedProxy.js` | `src/Server/AGENTS.md` |
| `src/Dev/`, `client/odac.dev.js`, `src/Cli/StyleWatcher.js`, any code that catches an application error | `src/Dev/AGENTS.md` |
| Public behavior, `docs/` | `docs/AGENTS.md` |

## Code
- **Modules:** `src/` and `bin/` are CommonJS (`require` / `module.exports`). `client/` runs in the browser.
- **File system:** No synchronous `fs` calls on the request path; use `fs.promises`. Startup, shutdown, migrations and the CLI may use them.
- **Logging:** No `console.log` per request. It is for startup, shutdown and background events, the CLI, and output behind `Odac.Config.debug`. Error details never reach a visitor in production.
- **Debug mode:** `debug` defaults to `NODE_ENV !== 'production'`, so `odac dev` hot-reloads and `odac start` caches.
- **Async state:** Copy mutable class state (like `pendingMiddlewares`) into a local `const` before the first `await`; it can change before the async work reads it.
- **Dependencies:** Prefer native Node.js and browser APIs (`fetch`, `crypto`) over a new package.
- **Overrides:** After a security `overrides` entry in `package.json`, check that Jest and coverage still run. If a global override breaks one tool, give that tool a nested override (see `test-exclude`).
- **Error messages:** Tell the developer how to fix the problem.
- **Name:** Write "ODAC" in uppercase in text, logs and docs. The class and its variables stay `Odac`.
- **JSDoc:** Every exported member says *why* it exists, not just *what* it does.
- **No dialogue in code:** Comments never refer to a conversation with the user.

## Behavior to keep
- **Session:** `Odac.Request.setSession()` must run before anything reads `Odac.Request.session()`, including global middleware and form handling in `src/Route.js` that runs before the controller is resolved.
- **Token rotation:** Rotated tokens in `src/Auth.js` stay valid for a 30-second grace period (`auth.rotationGrace`), so concurrent requests do not log the user out. Never delete them immediately.
- **Crypto keys:** Never shorten a hash to make a key fit (`substring(0, 32)`); use a raw `Buffer` of the right length.
- **Escaping into inline JavaScript:** Escape backslashes before single quotes (`.replace(/\\/g, '\\\\').replace(/'/g, "\\'")`). In the other order an injected backslash disables the quote escape (XSS).
- **Client JSON:** `#ajax` in `client/odac.js` parses the response when `Content-Type` contains `application/json`, even without `dataType`.

## Tests
- Every change in behavior has a test for the success and the failure case.
- One directory per source module, one file per public method: `src/Auth.js` → `test/Auth/check.test.js`, `src/View/Form.js` → `test/View/Form/generateFieldHtml.test.js`. Jest runs the files in parallel, so tests must not share state.

## Working with the user
If a request has a safer or faster alternative, say so before starting; the user decides.
