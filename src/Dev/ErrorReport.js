const fsPromises = require('fs').promises
const nodeCrypto = require('crypto')
const path = require('path')
const {inspect} = require('util')

const FRAMEWORK_DIR = path.resolve(__dirname, '../..')
// Files whose content may be shown. Configuration (`odac.json`, `.env`) is left out: it holds secrets.
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.html', '.css'])
const MAX_SOURCE_SIZE = 2 * 1024 * 1024
const MAX_MESSAGE = 4000
const MAX_LINE = 300
const MAX_STACK = 30
const MAX_CAUSES = 5
// Source lines shown before and after the failing one.
const CONTEXT = 4

const STACK_FRAME = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/
// Node starts the stack of a file that does not parse with `<path>:<line>`.
const SYNTAX_HEADER = /^(.+):(\d+)$/
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g

const clean = (text, max = MAX_MESSAGE) => {
  const plain = String(text).replace(ANSI, '')
  return plain.length > max ? `${plain.slice(0, max)}…` : plain
}

const isInside = (dir, file) => {
  const relative = path.relative(dir, file)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

// Reads the thrown value once. Anything can be thrown, including objects whose getters throw.
function read(error) {
  try {
    if (error !== null && typeof error === 'object' && (error instanceof Error || typeof error.message === 'string')) {
      return {
        name: clean(error.name || 'Error', 200),
        message: clean(error.message ?? ''),
        stack: typeof error.stack === 'string' ? error.stack : '',
        cause: error.cause
      }
    }
    return {name: 'Error', message: clean(typeof error === 'string' ? error : `Thrown value: ${inspect(error, {depth: 1})}`), stack: ''}
  } catch {
    return {name: 'Error', message: 'Unreadable thrown value', stack: ''}
  }
}

function causes(cause) {
  const list = []
  const seen = new Set()
  while (cause !== undefined && cause !== null && !seen.has(cause) && list.length < MAX_CAUSES) {
    seen.add(cause)
    const {name, message, cause: next} = read(cause)
    list.push(`${name}: ${message}`)
    cause = next
  }
  return list
}

/**
 * Turns thrown values into plain descriptions the error overlay can show.
 *
 * Why: controller, view, loader and build failures all name their place differently (a stack, a
 * template line, a `path:line` header). One shape keeps the browser side free of those cases,
 * and one place decides which files may be quoted.
 */
class ErrorReport {
  #root
  #realRoot = null

  /** @param {string} root Project root. */
  constructor(root) {
    this.#root = path.resolve(root)
  }

  /**
   * Describes an error.
   * @param {*} error The thrown value. A template RenderError is resolved to what the template threw.
   * @param {object} [context]
   * @param {string} [context.kind] `server`, `view`, `load`, `css` or `js`.
   * @param {string} [context.request] `GET /path`, when a request failed.
   * @param {string} [context.file] Place of the failure when the error does not tell it.
   * @param {string} [context.fallback] File to name when neither the context nor the error names one.
   * @param {number} [context.line]
   * @param {number} [context.column]
   * @returns {Promise<{id: string, kind: string, name: string, message: string, request?: string, file?: string,
   *   line?: number, column?: number, code?: Array<{line: number, text: string}>, usedIn: string[], causes: string[],
   *   stack: string[]}>}
   */
  async describe(error, {kind = 'server', request, file, line, column, fallback} = {}) {
    const root = (this.#realRoot ??= await fsPromises.realpath(this.#root).catch(() => this.#root))
    const template = error?.template
    const {name, message, stack, cause} = read(template ? template.error : error)
    const frames = this.#frames(stack)
    const usedIn = template ? [...template.chain] : []

    let place = file ? {file, line, column} : null
    if (!place) {
      // Code a template calls (a class, a helper) fails deeper than the template: its own frame
      // comes before the template's compiled module.
      const compiled = template?.module ? frames.findIndex(frame => frame.file.includes(template.module)) : -1
      const candidates = compiled === -1 ? frames : frames.slice(0, compiled)
      place = this.#syntaxPlace(name, stack) ?? candidates.find(frame => this.#isSource(root, frame.file)) ?? null
      if (template) {
        const own = {file: template.file, line: typeof template.line === 'number' ? template.line : undefined}
        if (place && this.#isSource(root, path.resolve(this.#root, place.file)) && compiled !== -1) {
          usedIn.unshift(own.line ? `${own.file}:${own.line}` : own.file)
        } else place = own
      }
      if (!place && fallback) place = {file: fallback}
    }

    const report = {
      id: '',
      kind: template ? 'view' : kind,
      name,
      message,
      usedIn: usedIn.map(used => this.#display(root, used)),
      causes: causes(cause),
      stack: this.#stackLines(root, frames, template)
    }
    if (request) report.request = clean(request, 500)
    if (place) {
      report.file = this.#display(root, place.file)
      if (place.line) report.line = place.line
      if (place.column) report.column = place.column
      const code = place.line ? await this.#code(root, place.file, place.line) : null
      if (code) report.code = code
    }
    report.id = nodeCrypto
      .createHash('sha1')
      .update([report.kind, name, message, report.file ?? '', report.line ?? ''].join('\u0000'))
      .digest('hex')
      .slice(0, 16)
    return report
  }

  #frames(stack) {
    const frames = []
    for (const text of stack.split('\n')) {
      const match = STACK_FRAME.exec(text)
      if (!match) continue
      const file = match[2].replace(/^async /, '').replace(/^file:\/\//, '')
      if (path.isAbsolute(file)) frames.push({fn: match[1] ?? '', file, line: Number(match[3]), column: Number(match[4])})
    }
    return frames
  }

  #syntaxPlace(name, stack) {
    if (name !== 'SyntaxError') return null
    const match = SYNTAX_HEADER.exec(stack.split('\n', 1)[0])
    return match && path.isAbsolute(match[1]) ? {file: match[1], line: Number(match[2])} : null
  }

  // A file of the app itself: inside the project, not a dependency, dotfile or build cache.
  #isSource(root, file) {
    const base = isInside(root, file) ? root : isInside(this.#root, file) ? this.#root : null
    if (!base || (isInside(FRAMEWORK_DIR, file) && !isInside(FRAMEWORK_DIR, base))) return false
    if (!SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase())) return false
    return !path
      .relative(base, file)
      .split(path.sep)
      .some(segment => segment === 'node_modules' || segment.startsWith('.'))
  }

  #display(root, file) {
    if (!path.isAbsolute(file)) return file.replace(/^\.\//, '')
    for (const base of [root, this.#root]) if (isInside(base, file)) return path.relative(base, file)
    if (isInside(FRAMEWORK_DIR, file)) return `odac/${path.relative(FRAMEWORK_DIR, file)}`
    return file
  }

  #stackLines(root, frames, template) {
    return frames.slice(0, MAX_STACK).map(({fn, file, line, column}) => {
      const place = template?.module && file.includes(template.module) ? this.#display(root, template.file) : this.#display(root, file)
      const at = place === this.#display(root, file) ? `${place}:${line}:${column}` : `${place}:${template.line}`
      return fn ? `${clean(fn, 200)} (${at})` : at
    })
  }

  // The lines around a failure. The path is resolved through symlinks before it is judged, so a
  // link inside the project cannot quote a file outside it.
  async #code(root, file, line) {
    try {
      const real = await fsPromises.realpath(path.resolve(root, file))
      if (!this.#isSource(root, real)) return null
      const {size} = await fsPromises.stat(real)
      if (size > MAX_SOURCE_SIZE) return null
      const lines = (await fsPromises.readFile(real, 'utf8')).split(/\r\n?|\n/)
      if (lines.at(-1) === '') lines.pop()
      if (line > lines.length) return null
      const first = Math.max(1, line - CONTEXT)
      return lines.slice(first - 1, line + CONTEXT).map((text, index) => ({line: first + index, text: clean(text, MAX_LINE)}))
    } catch {
      return null
    }
  }
}

module.exports = ErrorReport
