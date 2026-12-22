/**
 * What currently fails to compile in view/css and view/js.
 *
 * Why: the compilers run beside the primary process while pages are served by a worker that is
 * replaced after a crash. The current list lives here, so it can be handed to a new worker as well
 * as to the running one. The list is always passed on whole: a receiver never has to have seen
 * an earlier message.
 */
class BuildFailures {
  #bySource = new Map()
  #listeners = new Set()

  /**
   * Replaces what is known about one source. Repeating the same failures is silent, so a watcher
   * that restarts over and over on a broken file causes no traffic.
   * @param {string} source What was compiled, e.g. `css:app.css`.
   * @param {Array<{error: {name: string, message: string}, context: object}>} failures Empty when it compiled.
   *   `context` is passed to ErrorReport.describe().
   */
  set(source, failures) {
    if (JSON.stringify(this.#bySource.get(source) ?? []) === JSON.stringify(failures)) return
    if (failures.length > 0) this.#bySource.set(source, failures)
    else this.#bySource.delete(source)
    const list = this.list()
    for (const listener of this.#listeners) listener(list)
  }

  /** Every current failure. */
  list() {
    return [...this.#bySource.values()].flat()
  }

  /**
   * Calls `listener` with the whole list whenever it changes.
   * @param {(failures: object[]) => void} listener
   */
  onChange(listener) {
    this.#listeners.add(listener)
  }
}

module.exports = BuildFailures
// `odac dev` fills this one and src/Server.js, in the same process, passes it on to the workers.
module.exports.current = new BuildFailures()
