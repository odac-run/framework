const nodeCrypto = require('crypto')
const fs = require('fs')
const fsPromises = fs.promises
const path = require('path')
const {pipeline} = require('stream')

const Hook = require('./Hook.js')
const canShowErrors = require('./Dev/gate.js')
const AssetCache = require('./Route/AssetCache.js')
const Cron = require('./Route/Cron.js')
const DevReload = require('./Route/DevReload.js')
const Internal = require('./Route/Internal.js')
const LoadFailures = require('./Route/LoadFailures.js')
const Lang = require('./Lang.js')
const Image = require('./View/Image.js')
const Lazy = require('./View/Lazy.js')
const MiddlewareChain = require('./Route/Middleware.js')
const RoutePattern = require('./Route/Pattern.js')
const RateLimit = require('./Route/RateLimit.js')
const {isBeingWritten} = require('./Route/SourceFile.js')
const {WebSocketServer} = require('./WebSocket.js')

let routes2 = {}
const StaticFile = require('./Route/StaticFile.js')

// HTTP status set by abort()/redirect() on a WebSocket request → close frame.
const WS_REJECT = {401: [4001, 'Unauthorized'], 403: [4003, 'Forbidden']}

/**
 * Closes a WebSocket whose request was ended by middleware or the handler.
 * Why: abort(401)/abort(403) keep the same close codes the built-in auth and
 * `false` middleware paths use; any other ending (redirect, custom status)
 * is a generic rejection.
 */
function closeRejected(ws, status) {
  const [code, reason] = WS_REJECT[status] ?? [4000, 'Request rejected']
  ws.close(code, reason)
}

class Route {
  loading = false
  routes = {}
  middlewares = {}
  _pendingMiddlewares = []
  _pendingRouteLoads = []
  #cycle = null
  #queuedCycle = null
  #devReload = null
  #errorOverlay = null
  #reloadTimer = null
  #failures = new LoadFailures(() => this.#errorOverlay)
  #wsServer = new WebSocketServer()
  #configCache = {}
  #assetCache = new AssetCache()
  #paramIndex = {}
  #paramIndexDirty = false
  // Counts route file loads. Each route is stamped with the load that registered it, so a load
  // can tell the routes it registered from older ones even when the file's mtime did not change.
  #loadGeneration = 0
  auth = {
    page: (path, authFile, file) => this.authPage(path, authFile, file),
    post: (path, authFile, file, options) => this.authPost(path, authFile, file, options),
    get: (path, authFile, file, options) => this.authGet(path, authFile, file, options),
    ws: (path, handler, options) => this.authWs(path, handler, options),
    use: (...middlewares) => new MiddlewareChain(this, [...middlewares.flat()], true)
  }

  async #runMiddlewares(Odac, middlewares) {
    if (!middlewares || middlewares.length === 0) return

    for (const mw of middlewares) {
      const middleware = typeof mw === 'function' ? mw : this.middlewares[mw]?.handler

      if (!middleware) {
        console.error(`Middleware not found: ${mw}`)
        // When the file is there but failed to load, that failure is the one to show.
        if (this.#errorOverlay && !this.#errorOverlay.attach(Odac.Request, [`${__dir}/middleware/${mw}.js`]))
          await this.#errorOverlay.capture(Odac, new Error(`Middleware "${mw}" not found (middleware/${mw}.js)`))
        await Odac.Request.abort(500)
        // Return false (not abort's undefined) so #executeController's guard
        // stops the chain and the controller never runs after the 500.
        return false
      }

      const result = await middleware(Odac)

      if (Odac.Request.res.finished) {
        return false
      }

      if (result === false) {
        await Odac.Request.abort(403)
        return false
      }

      if (result !== undefined && result !== true) {
        return result
      }
    }
  }

  async #executeController(Odac, controller) {
    if (controller.params) {
      for (let key in controller.params) {
        Odac.Request.data.url[key] = controller.params[key]
      }
    }

    const middlewareResult = await this.#runMiddlewares(Odac, controller.middlewares)
    if (middlewareResult !== undefined) return middlewareResult

    if (controller.action) {
      const ControllerModule = controller.cache
      const actionParts = controller.action.split('.')

      // Resolve the action starting from a given root (instance or the module).
      const resolve = root => {
        let method = root
        let context = root
        for (const segment of actionParts) {
          if (method) {
            context = method
            method = method[segment]
          }
        }
        return {method, context}
      }

      // Only instantiation may legitimately fail (e.g. the controller is a plain
      // object of static handlers, not a constructor). Keep the action call
      // itself OUTSIDE the try so a synchronous error inside the action is not
      // swallowed and does not trigger a second, static invocation.
      let instance = null
      let constructorError = null
      try {
        instance = new ControllerModule(Odac)
      } catch (e) {
        constructorError = e
      }

      let {method, context} = instance ? resolve(instance) : {method: undefined, context: undefined}
      // Fall back to a static method on the module when there is no instance
      // method (non-constructor controller, or a statically-defined action).
      if (typeof method !== 'function') ({method, context} = resolve(ControllerModule))

      if (typeof method === 'function') {
        return method.call(context, Odac)
      }
      if (this.#errorOverlay) {
        // A plain object of handlers is not a constructor; that is no failure of its own.
        const threw = constructorError && typeof ControllerModule === 'function' && !/is not a constructor/.test(constructorError.message)
        if (threw) await this.#errorOverlay.capture(Odac, constructorError)
        else
          await this.#errorOverlay.capture(Odac, new Error(`The controller has no "${controller.action}" action`), {file: controller.path})
      }
      return Odac.Request.abort(500)
    }

    if (typeof controller.cache === 'function') {
      return controller.cache(Odac)
    }
  }

  async check(Odac) {
    let url = Odac.Request.url.split('?')[0]
    if (url.endsWith('/')) url = url.slice(0, -1)
    // Auth is loaded lazily at the points where user code can actually run
    // (form processing, controller dispatch, custom 404 handlers) so that
    // asset requests — config-route files, public files, plain 404s — never
    // trigger a token-table query. Auth.check() memoizes a successful check on
    // the request instance, so user code still sees Odac.Auth.user() loaded
    // without a manual await, at most one token query per request.

    if (url.startsWith('/_odac/')) {
      Odac.Request.route = '_odac_internal'
    }

    // The body is read only when a route will handle the request: an upload to an unknown URL
    // is answered without being parsed or written to disk.
    if (
      ['post', 'put', 'patch', 'delete'].includes(Odac.Request.method) &&
      this.#hasHandler(Odac.Request.route, Odac.Request.method, url)
    ) {
      const formToken = await Odac.request('_odac_form_token')
      if (formToken) {
        // Form set-callbacks (Odac.fn) are user code and may read Odac.Auth.user().
        if (Odac.Auth) await Odac.Auth.check()
        Odac.Request.setSession()
        await Internal.processForm(Odac)
      }
    }
    if (
      Odac.Request.url === '/' &&
      Odac.Request.method === 'get' &&
      Odac.Request.header('X-Odac') === 'token' &&
      (Odac.Request.header('Referer') ?? '').startsWith((Odac.Request.ssl ? 'https://' : 'http://') + Odac.Request.host + '/') &&
      Odac.Request.header('X-Odac-Client') === Odac.Request.cookie('odac_client')
    ) {
      Odac.Request.header('Access-Control-Allow-Origin', (Odac.Request.ssl ? 'https://' : 'http://') + Odac.Request.host)
      Odac.Request.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      return {
        token: Odac.token()
      }
    }

    // Handle AJAX page load requests
    if (Odac.Request.method === 'get' && Odac.Request.header('X-Odac') === 'ajaxload') {
      let loadElements = Odac.Request.header('X-Odac-Load')
      if (loadElements) {
        Odac.Request.ajaxLoad = loadElements.split(',')
      }
      Odac.Request.isAjaxLoad = true
      Odac.Request.clientSkeleton = Odac.Request.header('X-Odac-Skeleton')

      // Parse client's current part values for smart diffing
      const partsHeader = Odac.Request.header('X-Odac-Parts')
      if (partsHeader) {
        // Client-supplied names: a null-prototype object keeps `__proto__` an ordinary key, and
        // a malformed escape is ignored for that entry instead of failing the request.
        const parts = Object.create(null)
        for (const entry of partsHeader.split(',')) {
          const idx = entry.indexOf('=')
          if (idx <= 0) continue
          try {
            parts[entry.substring(0, idx)] = decodeURIComponent(entry.substring(idx + 1))
          } catch {
            // Unchanged-part hints are an optimization; a bad entry just re-renders that part.
          }
        }
        Odac.Request.clientParts = parts
      }
    }
    if (Odac.Config?.route?.[url]) {
      // PROD CACHE HIT
      const cached = !Odac.Config.debug && this.#configCache[url]
      if (cached) return this.#asset(Odac, cached, range => this.#slice(cached.content, range))

      const filePath = Odac.Config.route[url]
      try {
        // One descriptor for stat and read, so the validators describe the bytes served.
        const handle = await fsPromises.open(filePath, 'r')
        let meta
        let content
        try {
          const stat = await handle.stat()
          if (stat.isFile()) {
            meta = {type: StaticFile.contentType(filePath), size: stat.size, etag: StaticFile.etag(stat), mtimeMs: stat.mtimeMs}
            // HEAD needs only the size. The prod cache holds file content, so it is
            // left for the next GET to fill.
            if (Odac.Request.method !== 'head') content = await handle.readFile()
          }
        } finally {
          await handle.close()
        }
        if (meta && !content) return this.#asset(Odac, meta)
        if (meta) {
          meta.size = content.length
          // PROD CACHE SET
          if (!Odac.Config.debug) this.#configCache[url] = {...meta, content}
          return this.#asset(Odac, meta, range => this.#slice(content, range))
        }
      } catch {
        // File not found or error, continue routing
      }
    }
    // HEAD is GET without a body (RFC 9110 §9.3.2): it resolves GET routes and
    // passes through the same auth and CSRF gates. Request.method stays 'head'
    // so user code can still tell the two apart; Node drops the body itself.
    const routeMethod = Odac.Request.method === 'head' ? 'get' : Odac.Request.method
    for (let method of ['#' + routeMethod, routeMethod]) {
      let controller = this.#controller(Odac.Request.route, method, url)
      if (controller) {
        if (!method.startsWith('#') || (await Odac.Auth.check())) {
          // Load the user before dispatch so controllers can call
          // Odac.Auth.user() synchronously (memoized: no-op for # routes
          // whose auth gate above already succeeded).
          if (Odac.Auth) await Odac.Auth.check()
          // After the auth gate (so a custom key can use Odac.Auth.user()), before the session
          // and CSRF work a flood would otherwise still pay for.
          if (controller.rateLimit && !(await RateLimit.consume(Odac, controller.rateLimit))) return
          Odac.Request.header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
          Odac.Request.setSession()
          const page = controller.cache?.file || controller.file
          if (typeof page === 'string') Odac.Request.page = page

          // Keyed on the route's own flag, never on a verb allowlist: any verb
          // missing from such a list (HEAD, OPTIONS, ...) would skip the check.
          if (controller.token && (!(await Odac.request('_token')) || !Odac.token(await Odac.Request.request('_token'))))
            return Odac.Request.abort(401)

          return await this.#executeController(Odac, controller)
        }
      }
    }
    let authPageController = this.#controller(Odac.Request.route, '#page', url)
    if (authPageController && (await Odac.Auth.check())) {
      Odac.Request.setSession()
      const page = authPageController.cache?.file || authPageController.file
      if (typeof page === 'string') Odac.Request.page = page
      return await this.#executeController(Odac, authPageController)
    }
    let pageController = this.#controller(Odac.Request.route, 'page', url)
    if (pageController) {
      // Same DX contract as method controllers: user loaded before dispatch.
      if (Odac.Auth) await Odac.Auth.check()
      Odac.Request.setSession()
      const page = pageController.cache?.file || pageController.file
      if (typeof page === 'string') Odac.Request.page = page
      return await this.#executeController(Odac, pageController)
    }

    let decodedUrl
    try {
      decodedUrl = decodeURIComponent(url)
    } catch {
      decodedUrl = null // Invalid URI encoding
    }

    if (decodedUrl && !decodedUrl.includes('\0')) {
      const publicDir = path.normalize(`${__dir}/public`)
      const safeUrl = decodedUrl.replace(/^[/\\]+/, '')
      const publicPath = path.normalize(path.join(publicDir, safeUrl))
      const relativePath = path.relative(publicDir, publicPath)

      if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath) && !StaticFile.isHidden(relativePath)) {
        // HEAD needs no body, so it goes straight to the descriptor path below.
        if (!Odac.Config.debug && Odac.Request.method !== 'head' && AssetCache.accepts(publicPath)) {
          const readHeader = name => Odac.Request.header(name)
          const cached = await this.#assetCache.get(publicPath, meta => !StaticFile.isFresh(readHeader, meta.etag, meta.mtimeMs))
          if (cached) return this.#asset(Odac, cached.meta, cached.content && (range => this.#slice(cached.content, range)))
        }

        // The response is built from the opened descriptor: its fstat gives the size and
        // validators of exactly the bytes streamed, even if the file is replaced meanwhile.
        let handle = null
        try {
          handle = await fsPromises.open(publicPath, 'r')
          const stat = await handle.stat()
          if (stat.isFile()) {
            const file = handle
            handle = null
            const meta = {type: StaticFile.contentType(publicPath), size: stat.size, etag: StaticFile.etag(stat), mtimeMs: stat.mtimeMs}
            // autoClose (the default) releases the descriptor when the stream ends or is destroyed.
            return this.#asset(
              Odac,
              meta,
              range => file.createReadStream(range ?? {}),
              () => file.close().catch(() => {})
            )
          }
        } catch {
          // File not found in public
        } finally {
          handle?.close().catch(() => {})
        }
      }
    }

    // Custom 404 handlers (run inside Request.abort) are user code — load the
    // user first so they can call Odac.Auth.user(). Skipped when no handler
    // exists so plain asset 404s never touch the token table.
    if (Odac.Auth && this.routes[Odac.Request.route]?.error?.[404]) await Odac.Auth.check()
    this.#explainNotFound(Odac.Request)
    return Odac.Request.abort(404)
  }

  // Under `odac dev`, a page that answers 404 because its controller or route file failed to load
  // shows that failure. The status stays 404.
  #explainNotFound(Request) {
    if (!this.#errorOverlay) return
    const path = Request.url.split('?')[0].replace(/\/$/, '')
    // A site whose route file never loaded has no table, and its requests fall back to `www`.
    const sites = new Set([Request.route, Request.host.split('.')[0]])
    const routeFiles = [...sites].map(site => `${__dir}/route/${site}.js`)
    this.#errorOverlay.attach(Request, [...this.#failures.behind(Request.route, Request.method, path), ...routeFiles])
  }

  /**
   * Shared response for config-route and public files.
   *
   * Why: one place applies the validators (ETag/Last-Modified → 304), byte ranges (206/416)
   * and the cache policy. HEAD, 304 and 416 never produce the body, so no stream is opened
   * just for Node to discard it; `release` frees whatever `body` would have consumed.
   *
   * @param {object} Odac Request-scoped instance.
   * @param {{type: string, size: number, etag: string, mtimeMs: number}} meta
   * @param {(range: {start: number, end: number}|null) => *} [body] Produces the response body.
   * @param {() => void} [release] Called when the body is not produced.
   */
  #asset(Odac, meta, body, release = () => {}) {
    const request = Odac.Request
    const lastModified = new Date(meta.mtimeMs).toUTCString()
    const readHeader = name => request.header(name)
    request.header('Cache-Control', StaticFile.cacheControl(request.url))
    request.header('ETag', meta.etag)
    request.header('Last-Modified', lastModified)
    request.header('Accept-Ranges', 'bytes')

    if (StaticFile.isFresh(readHeader, meta.etag, meta.mtimeMs)) {
      release()
      request.status(304)
      return request.end()
    }

    // If-Range carries a date here: weak ETags never satisfy it (RFC 9110 §13.1.5).
    const ifRange = readHeader('if-range')
    const range = !ifRange || ifRange === lastModified ? StaticFile.parseRange(readHeader('range'), meta.size) : null
    if (range === false) {
      release()
      request.header('Content-Range', `bytes */${meta.size}`)
      request.status(416)
      return request.end()
    }

    request.header('Content-Type', meta.type)
    if (range) {
      request.status(206)
      request.header('Content-Range', `bytes ${range.start}-${range.end}/${meta.size}`)
    }
    request.header('Content-Length', range ? range.end - range.start + 1 : meta.size)
    if (request.method === 'head' || !body) {
      release()
      return request.end()
    }
    return body(range)
  }

  #slice(content, range) {
    return range ? content.subarray(range.start, range.end + 1) : content
  }

  /**
   * Resolves a URL to its matching route controller using a two-phase strategy:
   * Phase 1 — O(1) exact hash-map match for static routes.
   * Phase 2 — Pre-indexed parametric match grouped by segment count to avoid full iteration.
   */
  #hasHandler(route, method, url) {
    for (const type of ['#' + method, method, '#page', 'page']) if (this.#controller(route, type, url)) return true
    return false
  }

  #controller(route, method, url) {
    const methodRoutes = this.routes[route]?.[method]
    if (!methodRoutes) return false

    // Phase 1: O(1) exact match
    if (methodRoutes[url]) return methodRoutes[url]

    // Phase 2: Parametric match via pre-built index (lazy rebuild on dirty)
    if (this.#paramIndexDirty) {
      this.#buildParamIndex()
      this.#paramIndexDirty = false
    }
    const methodIndex = this.#paramIndex[route]?.[method]
    if (!methodIndex) return false

    const urlSegments = url.split('/')
    const candidates = methodIndex.get(urlSegments.length)
    if (!candidates) return false

    for (const candidate of candidates) {
      const params = RoutePattern.match(candidate, urlSegments)
      if (!params) continue
      const {routeObj} = candidate
      return {
        action: routeObj.action,
        cache: routeObj.cache,
        file: routeObj.file,
        middlewares: routeObj.middlewares,
        params,
        token: routeObj.token
      }
    }

    return false
  }

  /**
   * Builds a segment-count-grouped index of parametric routes for O(1) lookup by segment count.
   * Eliminates per-request string parsing by pre-computing segment metadata at init time.
   * Called after every route initialization cycle (startup + hot-reload).
   * A segment is a parameter when it ends in `{name}`; text before the brace is a literal prefix
   * the raw segment must start with (`/@{org}` matches `/@acme`, not `/acme`), and the value is
   * the rest. Each bucket is ordered most specific first (static, then prefixed, then bare,
   * compared segment by segment from the left), so `/@{org}/settings` wins over
   * `/{project}/settings` whatever order the routes were declared in. Ties keep declaration order.
   * The rules live in Route/Pattern.js, shared with WebSocket routes.
   */
  #buildParamIndex() {
    const index = {}
    for (const route in this.routes) {
      index[route] = {}
      for (const method in this.routes[route]) {
        const methodMap = new Map()
        for (const key in this.routes[route][method]) {
          if (!key.includes('{')) continue
          const routeObj = this.routes[route][method][key]
          if (!routeObj) continue

          const compiled = RoutePattern.compile(key)
          if (compiled.paramMap.length === 0) continue
          let bucket = methodMap.get(compiled.count)
          if (!bucket) {
            bucket = []
            methodMap.set(compiled.count, bucket)
          }
          bucket.push({key, routeObj, ...compiled})
        }
        for (const bucket of methodMap.values()) bucket.sort(RoutePattern.bySpecificity)
        if (methodMap.size > 0) {
          index[route][method] = methodMap
        }
      }
    }
    this.#paramIndex = index
  }

  async #loadMiddlewares() {
    const middlewareDir = `${__dir}/middleware/`
    try {
      await fsPromises.access(middlewareDir)
    } catch {
      return
    }

    const files = await fsPromises.readdir(middlewareDir)
    for (const file of files) {
      if (!file.endsWith('.js')) continue
      const name = file.replace('.js', '')
      const path = `${middlewareDir}${file}`
      let stat
      try {
        stat = await fsPromises.stat(path)
      } catch {
        continue
      }
      const mtime = stat.mtimeMs
      if (isBeingWritten(stat)) continue
      const loaded = this.middlewares[name]
      if (!this.#needsLoad(path, loaded, mtime)) continue

      try {
        delete require.cache[require.resolve(path)]
        this.middlewares[name] = {path, mtime, handler: require(path)}
        this.#failures.loaded(path)
      } catch (err) {
        // A file saved mid-edit must not stop hot reload; the previous handler stays until
        // the file loads again.
        await this.#failures.failed('middleware', path, mtime, err)
      }
    }
  }

  /**
   * Runs one load cycle, or queues one behind the cycle in progress.
   * Why: dev reload must not tell the browser to refresh before the code it changed is
   * loaded. A call made while a cycle runs resolves after a fresh cycle that started later,
   * and concurrent callers share that single queued cycle.
   * @returns {Promise<void>}
   */
  #init() {
    if (this.#cycle) {
      this.#queuedCycle ??= this.#cycle.then(() => {
        this.#queuedCycle = null
        return this.#init()
      })
      return this.#queuedCycle
    }
    this.#cycle = this.#load().finally(() => {
      this.#cycle = null
    })
    return this.#cycle
  }

  /**
   * Loads middleware, hook, class and route files, reloading those that changed.
   * Why: runs at startup and, in debug mode, on every saved file and every 5 s; any failure is
   * logged and `loading` is always released, so one broken save can never stop hot reload for
   * the rest of the run.
   */
  async #load() {
    this.loading = true
    try {
      await this.#loadAll()
    } catch (e) {
      console.error(e)
    } finally {
      delete Odac.Route.buff
      this._pendingRouteLoads = []
      this.loading = false
    }
  }

  async #loadAll() {
    await this.#loadMiddlewares()
    await Hook.load(undefined, (file, error) => this.#failures.show(file, error))
    await this.#loadClasses()

    let dir
    try {
      dir = await fsPromises.readdir(`${__dir}/route/`)
    } catch (e) {
      if (e.code === 'ENOENT') console.error(`[ODAC] Route directory not found: \x1b[33m${__dir}/route/\x1b[0m`)
      else console.error(e)
      dir = []
    }

    for (const file of dir) {
      if (!file.endsWith('.js')) continue
      const name = file.replace('.js', '')
      await this.#failures.retry(name)
      await this.#loadRouteFile(file)
      await this.#reloadChangedControllers(name)
    }
    await this.#failures.sweep(() => this.#controllerFiles())

    Cron.init()
    this.#buildParamIndex()
  }

  /**
   * Loads the app's `class/` files that are new or changed.
   * Why: a class that fails to load (a half-saved edit) keeps its previous module and does not
   * stop the classes after it or the route files.
   */
  async #loadClasses() {
    const classDir = `${__dir}/class/`
    let files
    try {
      files = await fsPromises.readdir(classDir)
    } catch {
      return
    }
    if (!Odac.Route.class) Odac.Route.class = {}

    for (const file of files) {
      if (!file.endsWith('.js')) continue
      const name = file.replace('.js', '')
      const filePath = `${classDir}${file}`
      let stat
      try {
        stat = await fsPromises.stat(filePath)
      } catch {
        continue
      }
      if (isBeingWritten(stat)) continue
      const loaded = Odac.Route.class[name]
      if (!this.#needsLoad(filePath, loaded, stat.mtimeMs)) continue

      // Inside the try: an editor that saves by replacing the file can remove it between
      // stat() and require.resolve().
      try {
        delete require.cache[require.resolve(filePath)]
        Odac.Route.class[name] = {path: filePath, mtime: stat.mtimeMs, module: require(filePath)}
        this.#failures.loaded(filePath)
      } catch (err) {
        await this.#failures.failed('class', filePath, stat.mtimeMs, err)
      }
    }
  }

  /**
   * Whether a class or middleware file has to be required this cycle.
   * Why: a file whose last load failed is retried even when its own mtime is unchanged,
   * because the failure may come from a module it requires that has since been added or fixed.
   */
  #needsLoad(path, loaded, mtime) {
    return this.#failures.has(path) || !(loaded?.mtime >= mtime)
  }

  /**
   * Loads one route file when it is new or changed, then drops the routes it no longer
   * defines. If the file throws, its previous routes and cron jobs are kept so a half-saved
   * edit does not take the site down. It is retried every cycle, like a class: what it requires
   * may be the broken file.
   *
   * Why the extra checks: a cycle can run while an editor is saving. A file that an atomic save
   * has just replaced may be missing for a moment, and one being written may be empty or
   * partial. Neither may end the cycle or drop routes: a missing or still empty file is left for
   * the next cycle, and routes are dropped only when the file did not change while it loaded.
   */
  async #loadRouteFile(file) {
    const filePath = `${__dir}/route/${file}`
    const name = file.replace('.js', '')
    let stat
    let resolved
    try {
      stat = await fsPromises.stat(filePath)
      resolved = require.resolve(filePath)
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'MODULE_NOT_FOUND') console.error(err)
      return
    }
    const mtime = stat.mtimeMs
    if (routes2[name] && routes2[name] >= mtime && !this.#failures.has(filePath)) return
    if (isBeingWritten(stat)) return

    Odac.Route.buff = name
    delete require.cache[resolved]
    const previousJobs = Cron.clear(name)
    const previousMtime = routes2[name]
    routes2[name] = mtime
    const previousWs = this.#wsServer.unrouteSite(name)
    const generation = ++this.#loadGeneration

    try {
      const routeModule = require(filePath)
      // routeModule calls .set(), which pushes promises to _pendingRouteLoads
      if (typeof routeModule === 'function') routeModule(Odac)
    } catch (err) {
      this.#wsServer.restoreRoutes(previousWs)
      Cron.clear(name)
      Cron.restore(previousJobs)
      await this.#failures.failed('route file', filePath, mtime, err)
      await Promise.allSettled(this._pendingRouteLoads)
      this._pendingRouteLoads = []
      delete Odac.Route.buff
      return
    }

    // Wait for all route sets to complete for this file
    await Promise.all(this._pendingRouteLoads)
    this._pendingRouteLoads = []
    delete Odac.Route.buff

    // Saved again while it loaded: what ran may have been a partial write, so the routes it did
    // not register stay until the next cycle loads the finished file. The file's recorded mtime
    // is put back, so that cycle loads it even when the save kept the mtime (a coarse timestamp,
    // an atomic replace) and only the size changed.
    const after = await fsPromises.stat(filePath).catch(() => null)
    if (!after || after.mtimeMs !== mtime || after.size !== stat.size) {
      if (previousMtime === undefined) delete routes2[name]
      else routes2[name] = previousMtime
      return
    }

    this.#failures.loaded(filePath)
    this.#failures.dropStale(name, generation)

    // Drop routes of every type (page, post, put, error, ...) the file no longer defines.
    const site = this.routes[name]
    if (!site) return
    for (const type of Object.keys(site)) {
      for (const url of Object.keys(site[type])) {
        const routeObj = site[type][url]
        if (!routeObj) continue

        if (routeObj.loaded !== generation) {
          if (routeObj.type === 'controller' && routeObj.path) {
            try {
              delete require.cache[require.resolve(routeObj.path)]
            } catch {
              // Controller file already gone
            }
          }
          delete site[type][url]
        }
      }
    }
  }

  // Controllers edited without touching the route file are reloaded in place.
  async #reloadChangedControllers(name) {
    const site = this.routes[name]
    if (!site) return
    for (const type of Object.keys(site)) {
      for (const routeObj of Object.values(site[type])) {
        if (routeObj?.type !== 'controller' || !routeObj.path) continue
        const cStat = await fsPromises.stat(routeObj.path).catch(() => null)
        if (!cStat || isBeingWritten(cStat)) continue
        if (routeObj.mtime >= cStat.mtimeMs) {
          this.#failures.restored(routeObj.path, cStat.mtimeMs)
          continue
        }
        try {
          delete require.cache[require.resolve(routeObj.path)]
          routeObj.cache = require(routeObj.path)
          routeObj.mtime = cStat.mtimeMs
          this.#failures.loaded(routeObj.path)
        } catch (err) {
          await this.#failures.failed('controller', routeObj.path, cStat.mtimeMs, err)
        }
      }
    }
  }

  *#controllerFiles() {
    for (const site of Object.values(this.routes))
      for (const byUrl of Object.values(site))
        for (const routeObj of Object.values(byUrl)) if (routeObj?.type === 'controller') yield routeObj.path
  }

  async init() {
    // Before the first load, so files that are broken at startup are shown too.
    if (canShowErrors(Odac.Config)) {
      const ErrorOverlay = require('./Dev/ErrorOverlay.js')
      this.#errorOverlay ??= new ErrorOverlay({
        root: __dir,
        send: message => this.#devReload?.broadcast(message),
        version: () => this.devVersion
      })
    }
    await this.#init()
    // Hot reload only in debug mode: saved files reload at once through the watcher, and the
    // 5 s poll covers file systems where fs.watch reports nothing (some network/VM mounts).
    if (Odac.Config.debug) {
      this.#devReload = new DevReload({root: __dir, reload: () => this.#init(), greet: () => this.#errorOverlay?.greeting() ?? null})
      this.#devReload.start()
      this.#reloadTimer = setInterval(() => this.#init(), 5000)
      this.#reloadTimer.unref?.()
    }
    this.#registerInternalRoutes()
  }

  /**
   * Stops the debug-mode file watcher and 5 s poll and ends its browser connections.
   * Why: lets shutdown and tests release the watcher handles, the timer and open event streams.
   */
  stopDevReload() {
    clearInterval(this.#reloadTimer)
    this.#reloadTimer = null
    this.#devReload?.stop()
    this.#devReload = null
  }

  /**
   * Number of the last dev reload update, or null outside debug mode.
   * Why: pages are stamped with it (`data-odac-dev`) so the updates they miss while loading
   * are replayed when their change stream connects.
   * @returns {number|null}
   */
  get devVersion() {
    return this.#devReload?.version ?? null
  }

  /**
   * The browser error overlay, or null unless the app runs under `odac dev` (src/Dev/gate.js).
   * Why: Request and View hand it their errors; null keeps every one of those paths inert in
   * production.
   * @returns {import('./Dev/ErrorOverlay.js')|null}
   */
  get errorOverlay() {
    return this.#errorOverlay
  }

  #registerInternalRoutes() {
    if (!Odac.Route) Odac.Route = {}
    Odac.Route.buff = '_odac_internal'

    this.set(
      'POST',
      '/_odac/register',
      async Odac => {
        const csrfToken = await Odac.request('_token')
        if (!csrfToken || !Odac.token(csrfToken)) {
          return Odac.Request.abort(401)
        }
        return await Internal.register(Odac)
      },
      {token: true}
    )

    this.set(
      'POST',
      '/_odac/login',
      async Odac => {
        const csrfToken = await Odac.request('_token')
        if (!csrfToken || !Odac.token(csrfToken)) {
          return Odac.Request.abort(401)
        }
        return await Internal.login(Odac)
      },
      {token: true}
    )

    this.set(
      'POST',
      '/_odac/form',
      async Odac => {
        const csrfToken = await Odac.request('_token')
        if (!csrfToken || !Odac.token(csrfToken)) {
          return Odac.Request.abort(401)
        }
        const result = await Internal.customForm(Odac)
        if (result !== null) return result

        const __ = Lang.translator(Odac)
        return Odac.return({
          result: {
            success: false,
            message: __('No handler defined for this form')
          },
          errors: {_odac_form: __('Form action not configured')}
        })
      },
      {token: true}
    )

    this.set(
      'POST',
      '/_odac/magic-login',
      async Odac => {
        const csrfToken = await Odac.request('_token')
        if (!csrfToken || !Odac.token(csrfToken)) {
          return Odac.Request.abort(401)
        }
        return await Internal.magicLogin(Odac)
      },
      {token: true}
    )

    this.set(
      'GET',
      '/_odac/magic-verify',
      async Odac => {
        return await Internal.magicVerify(Odac)
      },
      {token: false}
    )

    // Renders a component a page deferred with `<c:name lazy>`; Lazy.serve checks the token.
    this.set('GET', '/_odac/lazy', async Odac => await Lazy.serve(Odac), {token: false})

    // Change notifications for open tabs. Registered only in debug mode, so production has no
    // such route at all.
    if (this.#devReload) {
      const devReload = this.#devReload
      this.set('GET', '/_odac/dev', Odac => devReload.connect(Odac), {token: false})
    }

    this.set(
      'GET',
      '/_odac/img/{file}',
      async Odac => {
        const filename = Odac.Request.data.url.file
        if (!filename) return Odac.Request.abort(404)

        // Validate filename format: {name}-{dimension}-{hash8}.{ext}
        if (!/^[\w-]+-(?:\d+|o)-[a-f0-9]{8}\.(webp|avif|png|jpeg|jpg|tiff)$/.test(filename)) {
          return Odac.Request.abort(404)
        }

        const result = await Image.serve(filename)
        if (!result) return Odac.Request.abort(404)

        Odac.Request.header('Content-Type', result.type)
        Odac.Request.header('Content-Length', result.size)
        Odac.Request.header('Cache-Control', 'public, max-age=31536000, immutable')
        return result.stream
      },
      {token: false}
    )

    delete Odac.Route.buff
  }

  async request(req, res) {
    if (this.#errorOverlay?.serve(req, res)) return
    // Same generator as the WebSocket upgrade path; Odac.Request.id may be used to correlate logs.
    const id = nodeCrypto.randomUUID()
    let param
    try {
      // Instance construction parses the request (query/cookies/body wiring) and
      // can throw on malformed input; keep it inside the try so a crafted request
      // becomes a 500 instead of an unhandled rejection that kills the worker.
      param = Odac.instance(id, req, res)
      // Unknown virtual host / route table → 404, not a status-less empty 200.
      if (!this.routes[param.Request.route]) {
        this.#explainNotFound(param.Request)
        await param.Request.abort(404)
        return param.cleanup()
      }
      let result = this.check(param)
      if (result instanceof Promise) result = await result
      const Stream = require('./Stream.js')
      if (result instanceof Stream) return
      if (result && typeof result.pipe === 'function') {
        // HEAD has no body: release the source (image route, user controllers)
        // instead of reading it to the end only for Node to drop every chunk.
        if (param.Request.method === 'head') {
          result.destroy?.()
          param.Request.end()
          return param.cleanup()
        }
        param.Request.print()
        // pipeline() destroys the source when the client disconnects and
        // routes read errors here; pipe() did neither, leaking the file
        // descriptor on aborted downloads and crashing on a failed read.
        pipeline(result, param.Request.res, err => {
          param.Request.clearTimeout()
          if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
            console.error(JSON.stringify({level: 'ERROR', message: 'Response stream failed', error: err.message}))
          }
          param.cleanup()
        })
        // The request timeout is an idle deadline: each chunk proves progress.
        // Backpressure stops the chunks when the client stops reading, so a
        // stalled download still times out after one idle period.
        result.on('data', () => param.Request.refreshTimeout())
        return
      }
      if (param.Request.res.finished || param.Request.res.writableEnded) {
        param.cleanup()
        return
      }
      if (result) param.Request.end(result)
      await param.View.print(param)
      param.Request.print(param)
      param.cleanup()
    } catch (e) {
      console.error(e)
      // param may be undefined if instance construction itself threw.
      if (param) {
        await this.#errorOverlay?.capture(param, e)
        try {
          await param.Request.abort(500)
          if (!param.Request.res.writableEnded) param.Request.end()
        } catch (err) {
          console.error(err)
          param.Request.res.destroy?.()
        }
        return param.cleanup()
      }
      if (await this.#errorOverlay?.answer(req, res, e)) return
      try {
        res.statusCode = 500
        res.end()
      } catch {
        res.destroy?.()
      }
    }
  }

  use(...middlewares) {
    return new MiddlewareChain(this, [...middlewares.flat()])
  }

  /**
   * Creates a rate-limit middleware whose single budget is shared by every route it wraps.
   *
   * Why: the per-route `{rateLimit}` option limits one route; this covers a group
   * (`Odac.Route.use(Odac.Route.rateLimit({max: 100})).post(...).post(...)`).
   * @param {{max: number, window?: number, key?: function, name?: string}} options
   * @returns {function} Middleware.
   */
  rateLimit(options) {
    return RateLimit.middleware(options)
  }

  set(type, url, file, options = {}) {
    // Odac.Route.buff names the route file currently being loaded; set() reads
    // it to bucket the route. It only exists during synchronous loading. A route
    // registered from an async callback (setTimeout/promise/event) runs after
    // loading finished and buff was deleted — the route would silently land
    // under the `undefined` bucket and never match. Fail loudly instead.
    if (!Odac.Route.buff) {
      throw new Error(
        'Route.set() called with no active route file (Odac.Route.buff is unset). ' +
          'Register routes synchronously at the top level of a route file, not from ' +
          'async callbacks (setTimeout/promise/event handlers).'
      )
    }

    const capturedMiddlewares = this._pendingMiddlewares.length > 0 ? [...this._pendingMiddlewares] : undefined
    // Captured now: the load task below awaits fs.stat, and buff names whichever route file
    // is loading by the time it resumes.
    const routeName = Odac.Route.buff
    const generation = this.#loadGeneration

    if (Array.isArray(type)) {
      type = type.map(t => t.toLowerCase())
      for (const t of type) {
        this.set(t, url, file, options)
      }
      return this
    }

    if (!options) options = {}
    if (typeof url !== 'string') url = String(url)
    if (url.length && url.endsWith('/')) url = url.slice(0, -1)

    type = type.toLowerCase()
    // Validated now so a bad declaration fails the route file load, not the first request.
    const rateLimit = options.rateLimit ? RateLimit.normalize(options.rateLimit, `${routeName}:${type}:${url}`) : undefined

    const isFunction = typeof file === 'function'
    let path = `${__dir}/route/${routeName}.js`

    let action = null

    if (!isFunction && file) {
      if (typeof file === 'string' && file.includes('@')) {
        let arr = file.split('@')
        file = arr[0]
        action = arr[1]
        path = `${__dir}/controller/${file.replace(/\./g, '/')}.js`
      } else {
        path = `${__dir}/controller/${type.replace('#', '')}/${file}.js`
        if (typeof file === 'string' && file.includes('.')) {
          let arr = file.split('.')
          path = `${__dir}/controller/${arr[0]}/${type.replace('#', '')}/${arr.slice(1).join('.')}.js`
        }
      }
    }

    if (!this.routes[routeName]) this.routes[routeName] = {}
    if (!this.routes[routeName][type]) this.routes[routeName][type] = {}

    // Declaration-derived fields, refreshed on every (re)registration.
    const applyOptions = entry => {
      entry.file = file
      entry.middlewares = capturedMiddlewares
      entry.token = options.token ?? true
      entry.action = action
      entry.rateLimit = rateLimit
    }

    // Its stack names the line that declares the route, for a controller that turns out missing.
    const declared = this.#errorOverlay && !isFunction ? new Error() : null
    const declaration = {site: routeName, type, url, path, generation, retry: () => task()}

    const task = async () => {
      if (this.routes[routeName][type][url]) {
        this.routes[routeName][type][url].loaded = generation
        if (!isFunction) {
          try {
            const stat = await fsPromises.stat(path)
            if (this.routes[routeName][type][url].mtime < stat.mtimeMs) {
              delete this.routes[routeName][type][url]
              delete require.cache[require.resolve(path)]
            } else {
              // The controller is unchanged, but the route file may have changed what wraps it.
              applyOptions(this.routes[routeName][type][url])
              return
            }
          } catch {
            // File error, proceed to reload or re-set
          }
        } else {
          // Update inline function reference on hot reload
          this.routes[routeName][type][url].cache = file
          this.routes[routeName][type][url].mtime = Date.now()
          applyOptions(this.routes[routeName][type][url])
          return
        }
      }

      if (isFunction) {
        if (!this.routes[routeName][type][url]) this.routes[routeName][type][url] = {}
        this.routes[routeName][type][url].cache = file
        this.routes[routeName][type][url].type = 'function'
        this.routes[routeName][type][url].mtime = Date.now()
        this.routes[routeName][type][url].path = path
        this.routes[routeName][type][url].loaded = generation
        applyOptions(this.routes[routeName][type][url])
      } else {
        let stat
        try {
          stat = await fsPromises.stat(path)
        } catch {
          if (typeof file !== 'string' || !file) return
          const error = declared ?? new Error()
          error.message = `Controller not found: ${LoadFailures.relative(path)}`
          return this.#failures.unusable(declaration, `\x1b[31m[Odac]\x1b[0m Controller not found: \x1b[33m${path}\x1b[0m`, error)
        }
        try {
          const cache = require(path)
          this.routes[routeName][type][url] ??= {}
          Object.assign(this.routes[routeName][type][url], {cache, type: 'controller', mtime: stat.mtimeMs, path, loaded: generation})
          applyOptions(this.routes[routeName][type][url])
          this.#failures.loaded(path)
          this.#failures.registered(declaration)
        } catch (err) {
          this.#failures.postpone(declaration)
          await this.#failures.failed('controller', path, stat.mtimeMs, err)
        }
      }
    }

    this._pendingRouteLoads.push(task())

    // Mark parametric index for rebuild when route contains dynamic segments
    if (url.includes('{')) this.#paramIndexDirty = true

    return this
  }

  page(path, file) {
    if (typeof file === 'object' && !Array.isArray(file)) {
      this.set('page', path, _odac => {
        _odac.set(file)
        _odac.View.set(file)
        return
      })
      return this
    }
    if (file) this.set('page', path, file)
    return this
  }

  post(path, file, options) {
    this.set('post', path, file, options)
    return this
  }

  get(path, file, options) {
    this.set('get', path, file, options)
    return this
  }

  authPage(path, authFile, file) {
    if (typeof authFile === 'object' && authFile !== null && !Array.isArray(authFile)) {
      this.set('#page', path, _odac => {
        _odac.set(authFile)
        _odac.View.set(authFile)
        return
      })
      if (typeof file === 'object' && !Array.isArray(file)) {
        this.set('page', path, _odac => {
          _odac.set(file)
          _odac.View.set(file)
          return
        })
      } else if (file) {
        this.set('page', path, file)
      }
      return this
    }
    if (authFile) this.set('#page', path, authFile)
    if (file) {
      if (typeof file === 'object' && !Array.isArray(file)) {
        this.set('page', path, _odac => {
          _odac.set(file)
          _odac.View.set(file)
          return
        })
      } else {
        this.set('page', path, file)
      }
    }
    return this
  }

  authPost(path, authFile, file, options) {
    let opts = options
    let publicFile = file

    if (publicFile && typeof publicFile === 'object' && !opts) {
      opts = publicFile
      publicFile = undefined
    }

    if (authFile) this.set('#post', path, authFile, opts)
    if (publicFile) this.post(path, publicFile, opts)
    return this
  }

  authGet(path, authFile, file, options) {
    let opts = options
    let publicFile = file

    if (publicFile && typeof publicFile === 'object' && !opts) {
      opts = publicFile
      publicFile = undefined
    }

    if (authFile) this.set('#get', path, authFile, opts)
    if (publicFile) this.get(path, publicFile, opts)
    return this
  }

  error(code, file) {
    if (typeof file === 'object' && file !== null && !Array.isArray(file)) {
      this.set('error', code, _odac => {
        _odac.set(file)
        _odac.View.set(file)
      })
      return
    }
    this.set('error', code, file)
  }

  cron(controller) {
    return Cron.job(controller)
  }

  /**
   * Stops the cron scheduler during graceful shutdown.
   * Prevents new cron jobs from spawning while the process is terminating.
   */
  stopCron() {
    Cron.stop()
  }

  ws(path, handler, options = {}) {
    this.setWs('ws', path, handler, options)
    return this
  }

  authWs(path, handler, options = {}) {
    this.setWs('#ws', path, handler, options)
    return this
  }

  setWs(type, path, handler, options = {}) {
    const middlewares = this._pendingMiddlewares.length > 0 ? [...this._pendingMiddlewares] : undefined
    this._pendingMiddlewares = []

    const {token = true} = options
    const requireAuth = type === '#ws'

    const site = global.Odac?.Route?.buff ?? null
    let file = null
    if (typeof handler !== 'function') {
      file = `${__dir}/controller/${type.replace('#', '')}/${handler}.js`
      if (typeof handler === 'string' && handler.includes('.')) {
        let arr = handler.split('.')
        file = `${__dir}/controller/${arr[0]}/${type.replace('#', '')}/${arr.slice(1).join('.')}.js`
      }

      if (!fs.existsSync(file)) {
        const log = `\x1b[31m[Odac]\x1b[0m WebSocket Controller not found: \x1b[33m${file}\x1b[0m`
        this.#unusableSocket({site, type, url: path, path: file}, log, `WebSocket controller not found: ${LoadFailures.relative(file)}`)
        return
      }
      handler = require(file)
    }

    if (typeof handler !== 'function') {
      const log = `\x1b[31m[Odac]\x1b[0m Invalid WebSocket handler (not a function).`
      const message = `WebSocket controller does not export a function: ${LoadFailures.relative(file)}`
      this.#unusableSocket({site, type, url: path, path: file}, log, message)
      return
    }

    const wrappedHandler = async (ws, Odac) => {
      Odac.ws = ws

      ws.on('close', () => {
        if (Odac.cleanup && typeof Odac.cleanup === 'function') {
          Odac.cleanup()
        }
      })

      // Global Auth Check: Load user if valid tokens exist to simplify DX
      // This allows calling Odac.Auth.user() anywhere without manual await Odac.Auth.check()
      if (Odac.Auth) await Odac.Auth.check()

      if (requireAuth) {
        let isAuthenticated = false
        if (Odac.Auth) {
          isAuthenticated = await Odac.Auth.check()
        }
        if (!isAuthenticated) {
          ws.close(4001, 'Unauthorized')
          return
        }
      }

      if (token) {
        const wsToken = Odac.Request._wsHeaders ? Odac.Request._wsHeaders['sec-websocket-protocol'] : null
        const tokens = wsToken ? wsToken.split(',').map(t => t.trim()) : []
        const odacToken = tokens.find(t => t.startsWith('odac-token-'))

        if (!odacToken) {
          ws.close(4002, 'Missing token')
          return
        }

        const tokenValue = odacToken.replace('odac-token-', '')
        if (!Odac.token(tokenValue)) {
          ws.close(4002, 'Invalid token')
          return
        }
      }

      if (middlewares) {
        for (const mw of middlewares) {
          const middleware = typeof mw === 'function' ? mw : this.middlewares[mw]?.handler

          if (!middleware) {
            console.error(`Middleware not found: ${mw}`)
            await this.#errorOverlay?.announce(new Error(`Middleware "${mw}" not found (middleware/${mw}.js)`))
            ws.close(4000, 'Internal error')
            return
          }

          const result = await middleware(Odac)

          if (Odac.Request.ended) {
            closeRejected(ws, Odac.Request.statusCode)
            return
          }

          if (result === false) {
            ws.close(4003, 'Forbidden')
            return
          }

          if (result !== undefined && result !== true) {
            ws.close(4000, 'Middleware rejected')
            return
          }
        }
      }
      const res = handler(Odac)
      if (res instanceof Promise) await res
      if (Odac.Request.ended) {
        closeRejected(ws, Odac.Request.statusCode)
        return
      }
      ws.resume()
      return res
    }

    // Scoped to the route file being loaded (its subdomain), like HTTP routes, so a socket
    // defined for one site is not reachable through another host name.
    if (site !== null && !this.routes[site]) this.routes[site] = {}
    this.#wsServer.route(path, wrappedHandler, options, site)
  }

  /**
   * Records a socket whose controller is missing or unusable.
   * Why the route file runs again: sockets are registered while it runs, so once the controller
   * appears or changes, a fresh run is what registers this one.
   */
  #unusableSocket(declaration, log, message) {
    const mtimeOf = () =>
      fsPromises.stat(declaration.path).then(
        ({mtimeMs}) => mtimeMs,
        () => null
      )
    const error = new Error(message)
    const generation = this.#loadGeneration
    const record = async () => {
      const mtime = await mtimeOf()
      const retry = async () => {
        if ((await mtimeOf()) === mtime) return
        try {
          delete require.cache[require.resolve(declaration.path)]
        } catch {
          // The controller is gone: the route file reports it as missing.
        }
        delete routes2[declaration.site]
      }
      await this.#failures.unusable({...declaration, generation, retry}, log, error)
    }
    this._pendingRouteLoads.push(record())
  }

  handleWebSocketUpgrade(req, socket, head, Odac) {
    this.#wsServer.handleUpgrade(req, socket, head, Odac)
  }

  get wsServer() {
    return this.#wsServer
  }
}

module.exports = Route
