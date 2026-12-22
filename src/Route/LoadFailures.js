const fsPromises = require('fs').promises
const path = require('path')
const RoutePattern = require('./Pattern.js')

/**
 * Remembers which app files failed to load and which routes could not be set up because of it.
 *
 * Why: the hot reload loader runs on every save and every 5 s. A failure is retried each time,
 * since its cause may be another file it requires, but the developer must read about it once in
 * the terminal, and the error overlay (`odac dev`) must drop it as soon as it is fixed. A route
 * whose controller did not load has no entry in the route table, so its declaration is kept here
 * to register it when the controller works, and to explain the 404 it answers until then.
 *
 * @typedef {object} Declaration A route as its route file declared it.
 * @property {string} site Route file name.
 * @property {string} type Route type (`page`, `#get`, `ws`, ...).
 * @property {string} url
 * @property {string} path Controller file.
 * @property {number} generation Route file load that declared it.
 * @property {() => Promise<void>} [retry] Tries to register the route again.
 */
class LoadFailures {
  #overlay
  #files = new Map()
  #declarations = new Map()

  /** @param {() => (import('../Dev/ErrorOverlay.js')|null)} overlay Null outside `odac dev`. */
  constructor(overlay) {
    this.#overlay = overlay
  }

  /** Whether the last load of a file failed, so that it is retried although its mtime is unchanged. */
  has(file) {
    return this.#files.has(file)
  }

  /**
   * Records a file that threw while it was loaded.
   * @param {string} kind What the file is, as named in the log.
   * @param {string} file
   * @param {number} mtime
   * @param {*} error
   */
  async failed(kind, file, mtime, error) {
    const last = this.#files.get(file)
    const message = error?.message ?? String(error)
    this.#files.set(file, {kind, mtime, message})
    if (last?.mtime !== mtime || last.message !== message) {
      console.error(`\x1b[31m[Odac]\x1b[0m Failed to load ${kind}: \x1b[33m${file}\x1b[0m`)
      // A route file runs the app's own code; its stack tells which declaration threw.
      if (kind === 'route file') console.error(error)
      else console.error(`\x1b[31m[Odac]\x1b[0m ${message}`)
    }
    await this.show(file, error)
  }

  /** Clears the failure of a file that loaded, or that no longer matters. */
  loaded(file) {
    if (this.#files.delete(file)) this.#overlay()?.resolve(file)
  }

  /**
   * Clears a failure when the version of the file already in use is the current one again.
   * Why the mtime check: another route may have failed on this very version (a dependency broke
   * later); clearing that would make the overlay blink on every cycle.
   */
  restored(file, mtime) {
    if (this.#files.has(file) && this.#files.get(file).mtime !== mtime) this.loaded(file)
  }

  /**
   * Shows or clears a failure in the overlay only, for loaders that keep their own record.
   * @param {string} file
   * @param {*} [error] Omitted once the file is fine.
   */
  async show(file, error) {
    if (error === undefined) this.#overlay()?.resolve(file)
    else await this.#overlay()?.report(file, error, {kind: 'load', fallback: file})
  }

  /**
   * Keeps a route whose controller failed to load (see failed()) for the next cycle.
   * @param {Declaration} declaration
   */
  postpone(declaration) {
    const key = LoadFailures.#key(declaration)
    this.#declarations.set(key, {...declaration, unusable: null})
    this.#overlay()?.resolve(key)
  }

  /**
   * Keeps a route that has no usable controller: the file is missing or exports the wrong thing.
   * @param {Declaration} declaration
   * @param {string} log Line for the terminal.
   * @param {Error} error Created where the route is declared, so the overlay points there.
   */
  async unusable(declaration, log, error) {
    const key = LoadFailures.#key(declaration)
    const last = this.#declarations.get(key)
    this.#declarations.set(key, {...declaration, unusable: log})
    if (last?.unusable !== log || last.generation !== declaration.generation) console.error(log)
    await this.#overlay()?.report(key, error, {kind: 'load'})
  }

  /** Forgets a declaration whose route is registered. */
  registered(declaration) {
    this.#forget(LoadFailures.#key(declaration))
  }

  /** Tries the postponed routes of a route file again. */
  async retry(site) {
    for (const declaration of [...this.#declarations.values()]) if (declaration.site === site) await declaration.retry?.()
  }

  /** Forgets the declarations a route file no longer makes. */
  dropStale(site, generation) {
    for (const [key, declaration] of this.#declarations)
      if (declaration.site === site && declaration.generation !== generation) this.#forget(key)
  }

  /**
   * Clears failures nothing can resolve any more: deleted files, and controllers no route names.
   * @param {() => Iterable<string>} controllers Controller files of the registered routes.
   */
  async sweep(controllers) {
    if (this.#files.size === 0) return
    const used = new Set(controllers())
    for (const declaration of this.#declarations.values()) used.add(declaration.path)
    for (const [file, {kind}] of [...this.#files]) {
      const orphan = kind === 'controller' && !used.has(file)
      if (orphan || !(await fsPromises.stat(file).catch(() => null))) this.loaded(file)
    }
  }

  /**
   * Overlay keys of the failures behind a URL that has no route.
   * @param {string} site
   * @param {string} method Lowercase HTTP method.
   * @param {string} url Path without query and trailing slash.
   * @returns {string[]}
   */
  behind(site, method, url) {
    const keys = []
    const types = new Set(['page', '#page', method, `#${method}`])
    const segments = url.split('/')
    for (const [key, declaration] of this.#declarations) {
      if (declaration.site !== site || !types.has(declaration.type)) continue
      if (declaration.url !== url && !RoutePattern.match(RoutePattern.compile(declaration.url), segments)) continue
      keys.push(declaration.unusable ? key : declaration.path)
    }
    return keys
  }

  #forget(key) {
    if (this.#declarations.delete(key)) this.#overlay()?.resolve(key)
  }

  static #key({site, type, url}) {
    return [site, type, url].join('\u0000')
  }

  /** Path as shown to the developer. */
  static relative(file) {
    return path.relative(global.__dir ?? process.cwd(), file)
  }
}

module.exports = LoadFailures
