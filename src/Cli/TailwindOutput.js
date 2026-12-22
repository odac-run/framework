const fsPromises = require('node:fs').promises
const path = require('node:path')
const {stripVTControlCharacters} = require('node:util')

const DONE = /^Done in \S+$/
const BANNER = /^≈ tailwindcss\b/
const ERROR = /^([A-Za-z_$][\w$]*Error|Error)(?: \[\w+\])?: (.*)$/
const STACK_FRAME = /^\s+at .+:\d+:\d+\)?$/
// `<file>:<line>:<column>: <message>`, how Tailwind names the place of a syntax error.
const PLACE = /^(.+?):(\d+):(\d+): ([\s\S]*)$/
// Tailwind prints an error with one write, but a pipe may split it.
const FLUSH_MS = 50
const MAX_LINES = 50

const COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/g
const APPLY = /@apply\s+([^;{}]*)/g
const IMPORT = /@(?:import|reference)\s+(?:url\(\s*)?["']?([^"'()\s;]+)/g
const MAX_FILES = 50

/**
 * Reads what the Tailwind CLI prints and tells failures from progress.
 *
 * Why: the CLI has no machine-readable output and its watcher keeps running after a failed build,
 * so its stderr is the only source. A message can span lines and arrive in pieces.
 */
class TailwindOutput {
  #on
  #rest = ''
  #error = null
  #loose = []
  #timer = null

  /**
   * @param {object} on
   * @param {(failure: {name: string, message: string}) => void} on.error
   * @param {() => void} [on.done] A build finished. Not proof that the CSS compiles, see StyleWatcher.
   * @param {(line: string) => void} [on.line] Every line that is not progress, colours included.
   */
  constructor(on) {
    this.#on = on
  }

  /** @param {string} text Decoded stderr output, split anywhere. */
  write(text) {
    clearTimeout(this.#timer)
    const lines = (this.#rest + text).split('\n')
    this.#rest = lines.pop()
    for (const line of lines) this.#line(line)
    if (this.#error) this.#timer = setTimeout(() => this.#flush(), FLUSH_MS)
  }

  /**
   * Handles what is left once the process has ended.
   * @returns {string} Output that was neither progress nor an error, for a process that failed without naming one.
   */
  end() {
    clearTimeout(this.#timer)
    if (this.#rest) this.#line(this.#rest)
    this.#rest = ''
    this.#flush()
    return this.#loose.join('\n')
  }

  #line(raw) {
    const line = stripVTControlCharacters(raw).trimEnd()
    const text = line.trim()
    if (DONE.test(text)) {
      this.#flush()
      this.#on.done?.()
      return
    }
    if (BANNER.test(text)) return
    if (text) this.#on.line?.(raw)

    const match = ERROR.exec(line)
    if (match) {
      this.#flush()
      this.#error = {name: match[1], lines: [match[2]]}
    } else if (this.#error) {
      if (!STACK_FRAME.test(line) && this.#error.lines.length < MAX_LINES) this.#error.lines.push(line)
    } else if (text) {
      this.#loose.push(line)
      if (this.#loose.length > MAX_LINES) this.#loose.shift()
    }
  }

  #flush() {
    if (!this.#error) return
    const {name, lines} = this.#error
    this.#error = null
    this.#on.error({name, message: lines.join('\n').trimEnd()})
  }
}

const blank = text => text.replace(/[^\n]/g, ' ')

const position = (css, index) => {
  const before = css.slice(0, index).split('\n')
  return {line: before.length, column: before.at(-1).length + 1}
}

// A finder for the text a message is about, or null when it names nothing that can be searched for.
function finder(message) {
  const applied = /^Cannot apply [^`]*`([^`]+)`/.exec(message)
  if (applied) {
    return css => {
      for (const rule of css.matchAll(APPLY)) {
        const start = rule.index + rule[0].length - rule[1].length
        for (const token of rule[1].matchAll(/\S+/g)) if (token[0] === applied[1]) return start + token.index
      }
      return -1
    }
  }
  const named = /^Can't resolve '([^']+)'/.exec(message) ?? /theme function: `([^`]+)`/.exec(message)
  return named && (css => css.indexOf(named[1]))
}

/**
 * Finds the place a Tailwind error is about.
 *
 * Why: only syntax errors carry one. An unknown class in `@apply`, by far the most common mistake,
 * names just the class, so it is looked up in the stylesheet and the project files it imports.
 * Falls back to the stylesheet without a line rather than pointing at a wrong one.
 * @param {{name: string, message: string}} failure
 * @param {string} input Absolute path of the stylesheet.
 * @returns {Promise<{error: {name: string, message: string}, context: {kind: string, file: string, line?: number, column?: number}}>}
 */
async function locate({name, message}, input) {
  const known = name === 'CssSyntaxError' && PLACE.exec(message)
  if (known) {
    const context = {kind: 'css', file: known[1], line: Number(known[2]), column: Number(known[3])}
    return {error: {name, message: known[4]}, context}
  }

  const error = {name, message}
  const find = finder(message)
  const files = find ? [input] : []
  // Grows while it is walked: each file adds its imports.
  for (let i = 0; i < files.length && i < MAX_FILES; i++) {
    const source = await fsPromises.readFile(files[i], 'utf8').catch(() => null)
    if (source === null) continue
    const css = source.replace(COMMENT, blank)
    const index = find(css)
    if (index !== -1) return {error, context: {kind: 'css', file: files[i], ...position(css, index)}}
    for (const [, target] of css.matchAll(IMPORT)) {
      const file = path.resolve(path.dirname(files[i]), target.endsWith('.css') ? target : `${target}.css`)
      if (!files.includes(file)) files.push(file)
    }
  }
  return {error, context: {kind: 'css', file: input}}
}

module.exports = {TailwindOutput, locate}
