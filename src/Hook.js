const fsPromises = require('fs').promises
const path = require('path')
const {isBeingWritten} = require('./Route/SourceFile.js')

// The events the framework fires, by hook file. Hooks are a closed set with documented
// contracts, not a general event bus: a file or export outside this list is reported at load
// time instead of silently never running (e.g. a misspelled `logn`).
const EVENTS = {
  auth: new Set(['beforeLogin', 'login', 'loginFailed'])
}

/**
 * Loads the app's `hook/` directory and runs the framework lifecycle hooks it defines.
 * Why: some app logic belongs to framework events rather than to a route (recording the last
 * login, vetoing a banned account). Listeners registered from route files would pile up on
 * every hot reload, so hooks live in convention files that are reloaded like middleware.
 */
class Hook {
  static #modules = {}

  /**
   * Loads new or changed hook files and drops the ones that were removed.
   * Why: runs with the route loader (startup and every hot reload cycle). A file that fails to
   * load keeps its previous handlers, so a half-saved edit never disables a running hook. It is
   * retried every cycle, since the cause may be a module it requires, but logged only when the
   * failure changes.
   * @param {string} [dir] Directory to scan; defaults to `<app>/hook/`.
   * @param {(file: string, error?: Error) => (void|Promise<void>)} [notify] Told about each failed
   *   load, and without an error once that file loads or is removed.
   */
  static async load(dir = path.join(global.__dir || process.cwd(), 'hook'), notify = () => {}) {
    let files
    try {
      files = await fsPromises.readdir(dir)
    } catch {
      for (const {path: filePath, failure} of Object.values(Hook.#modules)) if (failure) await notify(filePath)
      Hook.#modules = {}
      return
    }

    const seen = new Set()
    for (const file of files) {
      if (!file.endsWith('.js')) continue
      const name = file.slice(0, -3)
      const filePath = path.join(dir, file)
      seen.add(name)

      // An atomic save can remove the file for a moment, and a save in progress leaves it empty:
      // both keep the loaded handlers (a veto hook must not lapse) until the next cycle.
      let stat
      try {
        stat = await fsPromises.stat(filePath)
      } catch {
        continue
      }
      if (isBeingWritten(stat)) continue
      const mtime = stat.mtimeMs
      const current = Hook.#modules[name]
      if (current && current.path === filePath && current.mtime >= mtime && !current.failure) continue

      if (!EVENTS[name]) {
        Hook.#modules[name] = {path: filePath, mtime, handlers: {}}
        console.error(
          `\x1b[33m[ODAC]\x1b[0m Unknown hook file ignored: \x1b[33m${filePath}\x1b[0m (known: ${Object.keys(EVENTS).join(', ')})`
        )
        continue
      }

      try {
        delete require.cache[require.resolve(filePath)]
        Hook.#modules[name] = {path: filePath, mtime, handlers: Hook.#handlers(name, filePath, require(filePath))}
        if (current?.failure) await notify(filePath)
      } catch (err) {
        // Without earlier handlers to keep, the file is marked failed so veto hooks it may
        // define fail closed.
        const failure = err?.message ?? String(err)
        const repeated = current?.failure === failure && current.mtime === mtime
        if (current) Object.assign(current, {mtime, failure})
        else Hook.#modules[name] = {path: filePath, mtime, handlers: {}, failed: true, failure}
        if (!repeated) {
          console.error(`\x1b[31m[ODAC]\x1b[0m Failed to load hook: \x1b[33m${filePath}\x1b[0m`)
          console.error(`\x1b[31m[ODAC]\x1b[0m ${failure}`)
        }
        await notify(filePath, err)
      }
    }

    for (const [name, {path: filePath, failure}] of Object.entries(Hook.#modules)) {
      if (seen.has(name)) continue
      delete Hook.#modules[name]
      if (failure) await notify(filePath)
    }
  }

  static #handlers(name, filePath, exported) {
    if (!exported || typeof exported !== 'object') throw new Error(`${filePath} must export an object of hook functions`)
    const handlers = {}
    for (const event of Object.keys(exported)) {
      if (!EVENTS[name].has(event)) {
        console.error(`\x1b[33m[ODAC]\x1b[0m Unknown ${name} hook "${event}" in ${filePath} (known: ${[...EVENTS[name]].join(', ')})`)
        continue
      }
      if (typeof exported[event] !== 'function') throw new Error(`${name} hook "${event}" in ${filePath} is not a function`)
      handlers[event] = exported[event]
    }
    return handlers
  }

  /**
   * Whether the app defines a hook.
   * Why: callers skip building the payload on the hot path when nothing listens.
   * @param {string} module Hook file name (e.g. 'auth').
   * @param {string} event Event name (e.g. 'login').
   * @returns {boolean}
   */
  static has(module, event) {
    return typeof Hook.#modules[module]?.handlers[event] === 'function'
  }

  /**
   * Whether a hook file exists but none of its handlers could be loaded.
   * Why: a file that fails on first load (syntax error, missing module) registers no handlers,
   * so has() reports false and a veto hook such as `beforeLogin` would be skipped, letting in
   * the accounts it exists to block. Veto callers check this to fail closed instead.
   * @param {string} module Hook file name (e.g. 'auth').
   * @returns {boolean}
   */
  static failed(module) {
    return Hook.#modules[module]?.failed === true
  }

  /**
   * Runs a hook and reports its outcome without throwing.
   * Why: each caller decides what a failing hook means (a veto hook fails closed, a
   * notification hook is ignored), so errors are logged here and returned, never raised.
   * @param {string} module Hook file name.
   * @param {string} event Event name.
   * @param {...*} args Arguments passed to the hook.
   * @returns {Promise<{ran: boolean, value?: *, error?: Error}>}
   */
  static async run(module, event, ...args) {
    // Captured before awaiting: a hot reload mid-call must not swap the handler.
    const handler = Hook.#modules[module]?.handlers[event]
    if (typeof handler !== 'function') return {ran: false}
    try {
      return {ran: true, value: await handler(...args)}
    } catch (error) {
      console.error(`\x1b[31m[ODAC]\x1b[0m ${module} hook "${event}" failed:`, error)
      return {ran: true, error}
    }
  }
}

module.exports = Hook
