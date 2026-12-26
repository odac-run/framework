# Development Error Overlay

Also covers `client/odac.dev.js`, `src/Cli/StyleWatcher.js` and every place that catches an application error.

- **One Gate (`src/Dev/gate.js`):** Error details may leave the server only when all three hold: `ODAC_DEV=1` (set by `odac dev`, deleted by `odac start`), `NODE_ENV` is not `production`, and `Config.debug`. `Config.debug` alone is not a production guard: `odac.json` can turn it on under `odac start`. Never add a second condition elsewhere; test `Odac.Route.errorOverlay`, which is `null` when the gate is closed.
- **Nothing Loaded in Production:** With the gate closed no module of `src/Dev/` but the gate is required and `/_odac/dev/overlay.js` is a 404. `client/odac.js` ships to visitors, so overlay code goes only into `client/odac.dev.js`. `test/Cli/start.test.js` runs the real `odac start` and `odac dev` against the same failures; add every new error path to both of its lists.
- **Caught Errors Must Be Handed Over:** Framework code that catches an application error and answers with a general message must pass it to `Odac.Route.errorOverlay?.capture()` (request) or `.announce()` (no request), or it is invisible in development.
- **Quoted Code:** `src/Dev/ErrorReport.js` alone decides which files may be quoted (source extensions inside the project, symlinks resolved, no `node_modules`, dotfiles or JSON). The browser never names a file for the server to read.
- **Tailwind "Done" Is Not Success:** The watcher prints it for any saved template while the CSS is broken. `src/Cli/StyleWatcher.js` clears an error only after a separate one-off compile succeeds.
