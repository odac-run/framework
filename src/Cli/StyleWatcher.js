const childProcess = require('node:child_process')
const fsPromises = require('node:fs').promises
const {TailwindOutput, locate} = require('./TailwindOutput.js')

const RESTART_MS = 1000

/**
 * Keeps one stylesheet compiled under `odac dev` and knows whether it currently compiles.
 *
 * Why more than a spawned `tailwindcss --watch`: the watcher prints "Done" for every saved
 * template, also while the stylesheet is broken, because it then only adds classes to the last
 * version that compiled. So after a failure "Done" is a hint, and a separate one-off compile
 * decides whether the error is gone. The first "Done" of a new watcher is a complete build and
 * needs no such check.
 */
class StyleWatcher {
  #options
  #spawn
  #log
  #process = null
  #check = null
  #checkAgain = false
  #restart = null
  #stopped = false
  #failing = false
  // Counts what was learned about the stylesheet, so an answer that took longer cannot overwrite a newer one.
  #revision = 0

  /**
   * @param {object} options
   * @param {string} options.cli Path of the Tailwind CLI script.
   * @param {string} options.input
   * @param {string} options.output
   * @param {string} options.name Name shown in the terminal.
   * @param {string} options.cwd Project root.
   * @param {(failures: object[]) => void} options.report Receives the current failure, or an empty list once fixed.
   * @param {Function} [options.spawn] Injectable for tests.
   * @param {(line: string) => void} [options.log] Terminal output.
   */
  constructor({spawn = childProcess.spawn, log = line => process.stderr.write(`${line}\n`), ...options}) {
    this.#options = options
    this.#spawn = spawn
    this.#log = log
  }

  /** Starts watching; a watcher that ends with an error is started again. */
  start() {
    clearTimeout(this.#restart)
    if (this.#stopped) return
    const {name, output} = this.#options
    const child = (this.#process = this.#run([output, '--watch=always'], ['pipe', 'ignore', 'pipe']))
    let failed = false
    let built = false

    const parser = new TailwindOutput({
      line: line => this.#log(`\x1b[31m[ODAC Style Error]\x1b[0m ${line}`),
      error: failure => {
        if (child !== this.#process) return
        failed = true
        this.#fail(failure)
      },
      done: () => {
        if (child !== this.#process) return
        const complete = !built && !failed
        built = true
        if (complete) this.#fixed()
        else this.#verify()
      }
    })
    child.stderr.setEncoding('utf8').on('data', text => parser.write(text))

    child.on('error', err => {
      this.#log(`❌ \x1b[31m[ODAC Style Error]\x1b[0m Failed to start watcher for ${name}: ${err.message}`)
    })
    // 'close' rather than 'exit': the error text may arrive after the exit.
    child.on('close', code => {
      const rest = parser.end()
      if (child !== this.#process || this.#stopped || code === 0 || code === null) return
      if (!failed) this.#fail({name: 'Error', message: rest || `The Tailwind watcher exited with code ${code}`})
      this.#log(`⚠️  Tailwind watcher for ${name} exited unexpectedly (code ${code}). Restarting in 1s...`)
      this.#restart = setTimeout(() => this.start(), RESTART_MS)
    })
  }

  /** Ends the watcher and a running check. */
  stop() {
    this.#stopped = true
    clearTimeout(this.#restart)
    this.#process?.kill()
    this.#check?.kill()
  }

  #run([output, ...flags], stdio) {
    const {cli, input, cwd} = this.#options
    return this.#spawn(process.execPath, [cli, '-i', input, '-o', output, ...flags], {stdio, cwd})
  }

  async #fail(failure) {
    this.#failing = true
    const revision = ++this.#revision
    const located = await locate(failure, this.#options.input)
    if (revision === this.#revision && !this.#stopped) this.#options.report([located])
  }

  #fixed() {
    if (!this.#failing) return
    this.#failing = false
    this.#revision++
    this.#options.report([])
  }

  // Compiles the stylesheet once, to stdout, and believes only that.
  #verify() {
    if (!this.#failing || this.#stopped) return
    if (this.#check) {
      this.#checkAgain = true
      return
    }
    this.#checkAgain = false
    const revision = this.#revision
    const child = (this.#check = this.#run(['-'], ['ignore', 'pipe', 'pipe']))
    let css = ''
    let failure = null
    const parser = new TailwindOutput({error: found => (failure ??= found)})
    child.stdout.setEncoding('utf8').on('data', text => (css += text))
    child.stderr.setEncoding('utf8').on('data', text => parser.write(text))

    let ended = false
    const end = code => {
      if (ended) return
      ended = true
      parser.end()
      this.#check = null
      if (this.#stopped) return
      // The watcher reported something while this ran: that is newer.
      if (revision === this.#revision) {
        if (code === 0) {
          this.#fixed()
          this.#refresh(css)
        } else if (failure) this.#fail(failure)
      }
      if (this.#checkAgain) this.#verify()
    }
    child.on('error', () => end(null))
    child.on('close', end)
  }

  /**
   * Starts the watcher afresh when the page would still get old CSS.
   * Why: a fix the watcher does not see as a change of the stylesheet, such as creating the file
   * a failing `@import` names, leaves it on the last version that compiled.
   */
  async #refresh(css) {
    const revision = this.#revision
    const written = await fsPromises.readFile(this.#options.output, 'utf8').catch(() => null)
    if (this.#stopped || revision !== this.#revision || written?.trimEnd() === css.trimEnd()) return
    const old = this.#process
    this.start()
    old?.kill()
  }
}

module.exports = StyleWatcher
