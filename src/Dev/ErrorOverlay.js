const fsPromises = require('fs').promises
const nodeCrypto = require('crypto')
const path = require('path')
const ErrorReport = require('./ErrorReport.js')

const CLIENT_FILE = path.resolve(__dirname, '../../client/odac.dev.js')
const CLIENT_URL = '/_odac/dev/overlay.js'
// A broken build can fail in many files at once; the first ones are what the developer fixes.
const MAX_STANDING = 50
const MAX_PER_REQUEST = 10
// Errors outside a request happen while no tab may be listening: a page is still loading, or the
// worker is restarting. They are kept this long for tabs that connect meanwhile.
const HOLD_MS = 10000
const MAX_HELD = 10
const NO_STORE = 'no-store, no-cache, must-revalidate, max-age=0'

const SCRIPT_UNSAFE = /[<>&\u2028\u2029]/g
const escapeForScript = json => json.replace(SCRIPT_UNSAFE, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

const HEAD = /<head(?:\s[^>]*)?>/i
const HTML = /<html(?:\s[^>]*)?>/i

// Whether the browser is loading a page (not a fetch, image or script), so the answer can carry
// the overlay itself. Browsers send Sec-Fetch-Dest on localhost and HTTPS only.
function isDocument(headers) {
  const destination = headers['sec-fetch-dest']
  if (destination) return destination === 'document' || destination === 'iframe' || destination === 'frame'
  return !headers['x-odac'] && !headers['x-requested-with'] && (headers.accept ?? '').includes('text/html')
}

/**
 * Shows server errors in the browser while an app runs under `odac dev`.
 *
 * Why: a failing controller or view answered an empty 500 and the reason was only in the
 * terminal. A failed page load carries its error in the page; a failed background request (AJAX,
 * form, API) keeps its response unchanged and reaches the open tab through the dev stream.
 *
 * Two kinds of errors: a *standing* one (a file that does not load or compile) stays until it is
 * resolved and is given to every tab; a *passing* one belongs to one request or one moment.
 *
 * Only constructed when src/Dev/gate.js allows it, so production has no instance at all.
 */
class ErrorOverlay {
  #report
  #send
  #version
  #standing = new Map()
  #builds = []
  #buildsUpdate = 0
  #attached = new WeakMap()
  #held = []

  /**
   * @param {object} options
   * @param {string} options.root Project root.
   * @param {(message: object) => void} options.send Sends a message to every open tab.
   * @param {() => (number|null)} [options.version] Number of the last dev reload update.
   */
  constructor({root, send, version = () => null}) {
    this.#report = new ErrorReport(root)
    this.#send = send
    this.#version = version
  }

  /**
   * Records the error a request failed with. Never throws: it runs inside error handling.
   * @param {object} Odac Request-scoped instance.
   * @param {*} error
   * @param {object} [context] See ErrorReport.describe().
   */
  async capture(Odac, error, context = {}) {
    try {
      const Request = Odac.Request
      const headers = Request.req?.headers ?? {}
      const method = String(Request.method ?? 'get').toUpperCase()
      const report = await this.#report.describe(error, {...context, request: `${method} ${Request.url ?? ''}`})
      if (isDocument(headers) && Request.res && !Request.res.headersSent) {
        this.#attach(Request, report)
        return
      }
      this.#send({error: report, page: this.#pageOf(headers)})
    } catch (e) {
      this.#log('The error overlay could not record an error', e)
    }
  }

  /**
   * Shows standing errors as the reason a page load failed.
   * @param {object} Request
   * @param {string[]} keys Keys given to report(); unknown ones are skipped.
   * @returns {boolean} Whether any of them stands.
   */
  attach(Request, keys) {
    const reports = keys.map(key => this.#standing.get(key)?.report).filter(Boolean)
    if (isDocument(Request.req?.headers ?? {}) && Request.res && !Request.res.headersSent)
      for (const report of reports) this.#attach(Request, report)
    return reports.length > 0
  }

  #attach(Request, report) {
    const attached = this.#attached.get(Request) ?? []
    if (attached.length < MAX_PER_REQUEST && !attached.some(known => known.id === report.id)) attached.push(report)
    this.#attached.set(Request, attached)
  }

  /**
   * Shows an error that belongs to no request: an unhandled rejection or a WebSocket handler.
   * Never throws or rejects: it runs inside error handling.
   * @param {*} error
   */
  async announce(error) {
    const report = await this.describe(error)
    if (report) this.#hold({error: report, once: nodeCrypto.randomUUID(), until: Date.now() + HOLD_MS, version: this.#version()})
  }

  /**
   * Shows the error that ended the previous worker.
   * Why it waits for the first tab: open tabs reconnect only some time after the restart.
   * @param {object} report From describe(), called in the worker that crashed.
   */
  crashed(report) {
    this.#hold({error: report, once: nodeCrypto.randomUUID(), until: null})
  }

  /**
   * Describes an error without showing it. Never rejects.
   * @param {*} error
   * @param {object} [context] See ErrorReport.describe().
   * @returns {Promise<object|null>}
   */
  async describe(error, context) {
    try {
      return await this.#report.describe(error, context)
    } catch (e) {
      this.#log('The error overlay could not record an error', e)
      return null
    }
  }

  // `once` lets a tab that gets an error both live and in its greeting show it a single time.
  #hold(entry) {
    this.#held.push(entry)
    if (this.#held.length > MAX_HELD) this.#held.shift()
    this.#send({error: entry.error, once: entry.once})
  }

  /**
   * Records a standing error under `key`, replacing the previous one of that key.
   * @param {string} key What failed, e.g. a file path.
   * @param {*} error
   * @param {object} [context] See ErrorReport.describe().
   */
  async report(key, error, context) {
    // Claims the key now: a resolve() that comes while the description is prepared wins.
    const claim = {report: this.#standing.get(key)?.report ?? null}
    if (!this.#standing.has(key) && this.#standing.size >= MAX_STANDING) return
    this.#standing.set(key, claim)
    try {
      const report = await this.#report.describe(error, context)
      if (this.#standing.get(key) !== claim) return
      const repeated = claim.report?.id === report.id
      claim.report = report
      if (!repeated) this.#send(this.message())
    } catch (e) {
      this.#log('The error overlay could not record an error', e)
    }
  }

  /** Removes the standing error of `key` once its cause is fixed. */
  resolve(key) {
    const known = this.#standing.get(key)
    if (!this.#standing.delete(key)) return
    if (known.report) this.#send(this.message())
  }

  /**
   * Replaces the standing errors of the CSS and JS compilers.
   * Why the whole list at once: one mistake turning into another is a single change for the tabs,
   * so the overlay does not close and open again in between.
   * @param {Array<{error: object, context: object}>} failures See src/Cli/BuildFailures.js.
   */
  async builds(failures) {
    const update = ++this.#buildsUpdate
    const described = failures.slice(0, MAX_STANDING).map(({error, context}) => this.describe(error, context))
    const reports = (await Promise.all(described)).filter(Boolean)
    // A later list was given while the files of this one were read.
    if (update !== this.#buildsUpdate) return
    const ids = list => list.map(({id}) => id).join()
    const repeated = ids(reports) === ids(this.#builds)
    this.#builds = reports
    if (!repeated) this.#send(this.message())
  }

  /** What a tab receives when it connects: the standing errors, and recent ones it may have missed. */
  greeting() {
    const now = Date.now()
    // An update since then may have fixed the error. A crash is news until a tab has seen it.
    this.#held = this.#held.filter(
      ({until, version}) => until === null || (until > now && (version === undefined || version === this.#version()))
    )
    for (const entry of this.#held) entry.until ??= now + HOLD_MS
    return {...this.message(), held: this.#held.map(({error, once}) => ({error, once}))}
  }

  /** The standing errors, as the message every tab receives when they change. */
  message() {
    const reports = [...this.#standing.values()].map(({report}) => report).filter(Boolean)
    // Two scripts that import the same broken file fail with the same error.
    return {errors: [...new Map([...reports, ...this.#builds].map(report => [report.id, report])).values()]}
  }

  /**
   * Adds the overlay to a page, or answers a failed page load that has no HTML of its own.
   * Why here: Request.end() is where a View page, a controller's HTML string and a custom error
   * page all pass. Other bodies (JSON, text, fragments for AJAX) are returned untouched.
   * @param {object} Request
   * @param {*} body
   * @param {{status: number, type?: string}} response
   * @returns {*} The body to send; the same value when nothing was added.
   */
  decorate(Request, body, {status, type}) {
    if (!isDocument(Request.req?.headers ?? {})) return body
    const errors = this.#attached.get(Request) ?? []
    const isHtml = !type || /^text\/html\b/i.test(type)
    if (typeof body === 'string' && isHtml) {
      const tag = HEAD.exec(body) ?? HTML.exec(body)
      if (tag) {
        const at = tag.index + tag[0].length
        return body.slice(0, at) + this.#tags(errors) + body.slice(at)
      }
    }
    if (errors.length === 0 || status < 400 || (typeof body === 'object' && body !== null)) return body
    return this.#page(errors, status, typeof body === 'string' && isHtml ? body : '')
  }

  /**
   * Answers a request that failed before it had a request context (a class constructor or
   * malformed input threw).
   * @returns {Promise<boolean>} Whether the response was sent.
   */
  async answer(req, res, error) {
    try {
      const report = await this.#report.describe(error, {request: `${req.method} ${req.url}`})
      if (!isDocument(req.headers ?? {}) || res.headersSent) {
        this.#send({error: report, page: this.#pageOf(req.headers ?? {})})
        return false
      }
      res.writeHead(500, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': NO_STORE})
      res.end(this.#page([report], 500, ''))
      return true
    } catch (e) {
      this.#log('The error overlay could not answer a failed request', e)
      return false
    }
  }

  /**
   * Serves the overlay script.
   * Why outside the route table: it must load even when what fails is something every route runs
   * through, such as a class constructor or the session store.
   * @returns {boolean} Whether the request was for the script.
   */
  serve(req, res) {
    if (req.method !== 'GET' || req.url !== CLIENT_URL) return false
    fsPromises
      .readFile(CLIENT_FILE)
      .then(script => {
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': NO_STORE,
          'X-Content-Type-Options': 'nosniff'
        })
        res.end(script)
      })
      .catch(e => {
        this.#log('The error overlay script could not be served', e)
        res.destroy?.()
      })
    return true
  }

  #tags(errors) {
    const data = {v: this.#version(), errors, standing: this.message().errors}
    return (
      `<script type="application/json" id="odac-dev-overlay">${escapeForScript(JSON.stringify(data))}</script>` +
      `<script src="${CLIENT_URL}"></script>`
    )
  }

  #page(errors, status, body) {
    return `<!DOCTYPE html><html lang="en"><head>${this.#tags(errors)}<title>${status} - ODAC</title></head><body>${body}</body></html>`
  }

  // Path of the page a background request came from; the tab showing it displays the error.
  #pageOf(headers) {
    try {
      const url = new URL(headers.referer)
      return url.host === headers.host ? url.pathname + url.search : null
    } catch {
      return null
    }
  }

  #log(message, error) {
    console.error(JSON.stringify({level: 'WARN', message: `[ODAC] ${message}`, error: error?.message}))
  }
}

module.exports = ErrorOverlay
