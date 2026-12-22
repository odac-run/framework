const fsPromises = require('fs').promises
const StaticFile = require('./StaticFile.js')

// The same ceiling the ODAC proxy applies per asset. Larger files are streamed.
const MAX_FILE_BYTES = 5 * 1024 * 1024
// Per worker: every worker process holds its own copy.
const MAX_TOTAL_BYTES = 32 * 1024 * 1024
// File timestamps are only as fine as the file system's clock tick, so a file rewritten twice
// in one tick looks unchanged. A file is cached once its last change is older than this.
const SETTLE_MS = 2000

const CACHEABLE = /\.(?:css|js|mjs)$/i

// ctime moves on every write and cannot be set back, so a deploy tool that preserves mtimes
// (rsync -a, tar) is still noticed.
function isSameFile(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino
}

/**
 * Keeps the compiled stylesheets and scripts of public/ in memory.
 *
 * Why: every page needs them, and streaming each one from disk costs an open, an fstat, the
 * reads and a close per request. A cached file costs one stat(), which stays so that a replaced
 * file is served at once: a time-based cache could answer a new `?v=` URL with the old content,
 * and browsers would keep that for a year.
 *
 * Bodies are stored uncompressed. The ODAC proxy compresses them, and refuses to cache a
 * response that already carries Content-Encoding.
 */
class AssetCache {
  // Least recently used first: a hit moves its entry to the end.
  #entries = new Map()
  #loading = new Map()
  #bytes = 0
  #maxFileBytes
  #maxTotalBytes
  #settleMs

  /**
   * @param {object} [limits] Overridable so the bounds are testable with small files.
   * @param {number} [limits.maxFileBytes]
   * @param {number} [limits.maxTotalBytes]
   * @param {number} [limits.settleMs] Minimum age of a file's last change before it is cached.
   */
  constructor({maxFileBytes = MAX_FILE_BYTES, maxTotalBytes = MAX_TOTAL_BYTES, settleMs = SETTLE_MS} = {}) {
    this.#maxFileBytes = Math.min(maxFileBytes, maxTotalBytes)
    this.#maxTotalBytes = maxTotalBytes
    this.#settleMs = settleMs
  }

  /**
   * Whether a file is of a kind this cache holds.
   * Why: lets the caller skip the stat() for images, media and downloads.
   * @param {string} file
   * @returns {boolean}
   */
  static accepts(file) {
    return CACHEABLE.test(file)
  }

  /** @returns {number} Bytes of file content currently held. */
  get bytes() {
    return this.#bytes
  }

  /**
   * Returns the current version of a file, reading it into memory when needed.
   * @param {string} file Absolute path the caller has already checked.
   * @param {(meta: object) => boolean} [needsBody] Asked before an uncached file is read, so a
   *   request that ends in a 304 does not load it.
   * @returns {Promise<{meta: {type: string, size: number, etag: string, mtimeMs: number}, content?: Buffer}|null>}
   *   Without `content` when `needsBody` declined; null when the file must be served from disk
   *   (missing, too large, just written or changing).
   */
  async get(file, needsBody = () => true) {
    let stat
    try {
      stat = await fsPromises.stat(file)
    } catch {
      this.#drop(file)
      return null
    }

    const known = this.#entries.get(file)
    if (known && isSameFile(known.stat, stat)) {
      this.#entries.delete(file)
      this.#entries.set(file, known)
      return known
    }
    this.#drop(file)

    if (!stat.isFile() || stat.size > this.#maxFileBytes) return null
    // A change time in the future (clock moved back) is not a recent write.
    if (Math.abs(Date.now() - stat.ctimeMs) < this.#settleMs) return null

    const meta = {type: StaticFile.contentType(file), size: stat.size, etag: StaticFile.etag(stat), mtimeMs: stat.mtimeMs}
    if (!needsBody(meta)) return {meta}

    // Requests arriving together after a start or deploy share one read. The version is part of
    // the key, so none of them joins a read of the content this file had before.
    const key = `${file}\0${stat.ino}\0${stat.ctimeMs}\0${stat.mtimeMs}\0${stat.size}`
    let loading = this.#loading.get(key)
    if (!loading) {
      loading = this.#load(file, stat, meta).finally(() => this.#loading.delete(key))
      this.#loading.set(key, loading)
    }
    return loading
  }

  async #load(file, stat, meta) {
    let content
    try {
      const handle = await fsPromises.open(file, 'r')
      try {
        content = await handle.readFile()
        // Checked after the read: a write during it would leave a mix of both versions.
        if (content.length !== stat.size || !isSameFile(stat, await handle.stat())) return null
      } finally {
        await handle.close()
      }
    } catch {
      return null
    }

    const entry = {meta, content, stat}
    this.#drop(file)
    this.#entries.set(file, entry)
    this.#bytes += content.length
    for (const oldest of this.#entries.keys()) {
      if (this.#bytes <= this.#maxTotalBytes) break
      this.#drop(oldest)
    }
    return entry
  }

  #drop(file) {
    const entry = this.#entries.get(file)
    if (!entry) return
    this.#entries.delete(file)
    this.#bytes -= entry.content.length
  }
}

module.exports = AssetCache
