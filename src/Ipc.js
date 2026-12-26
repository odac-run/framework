const cluster = require('node:cluster')
const {EventEmitter} = require('node:events')

function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

// worker.send() to a worker whose channel is closing emits 'error' on the worker when no
// callback is given; nothing listens for it, so it would crash the primary.
function sendToWorker(worker, message) {
  if (!worker || !worker.isConnected?.()) return
  worker.send(message, error => {
    if (error)
      console.error(JSON.stringify({level: 'WARN', message: 'Ipc could not reach a worker', worker: worker.id, error: error.message}))
  })
}

// INCRBYFLOAT and its window expiry in one atomic step. TTL -1 means the key has no expiry: a new
// key, or one left without it.
const INCR_WITH_TTL =
  "local v = redis.call('INCRBYFLOAT', KEYS[1], ARGV[1]) " +
  "if redis.call('TTL', KEYS[1]) == -1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end " +
  'return v'

// take(): KEYS = counter, its window id; ARGV = limit, ttl (s), id for a new window.
// A full window is left unchanged. A missing or non-positive count opens a new window under the
// given id; a count found without an id (written by incrBy) is adopted under it with its expiry.
// PTTL reads 0 in the last millisecond of a window; SET refuses PX 0, so the id gets 1 ms.
const TAKE =
  "local n = tonumber(redis.call('GET', KEYS[1]) or '0') or 0 " +
  "if n >= tonumber(ARGV[1]) then return {0, n, redis.call('GET', KEYS[2]) or ''} end " +
  'if n <= 0 then ' +
  "redis.call('SET', KEYS[1], 1, 'EX', ARGV[2]) redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[2]) " +
  'return {1, 1, ARGV[3]} end ' +
  "n = redis.call('INCR', KEYS[1]) " +
  "local ms = redis.call('PTTL', KEYS[1]) " +
  "if ms < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) ms = tonumber(ARGV[2]) * 1000 elseif ms == 0 then ms = 1 end " +
  "local w = redis.call('GET', KEYS[2]) " +
  "if not w then w = ARGV[3] redis.call('SET', KEYS[2], w, 'PX', ms) end " +
  'return {1, n, w}'

// giveBack(): KEYS = counter, its window id; ARGV = window id. Nothing changes unless the
// counter is still in that window; a count that reaches zero ends the window.
const GIVE_BACK =
  "if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end " +
  "if redis.call('DECR', KEYS[1]) <= 0 then redis.call('DEL', KEYS[1], KEYS[2]) end " +
  'return 1'

// lclaim(): KEYS = list, claim hash; ARGV = owner. Claims the list's current head (or the head
// an earlier claim named, taking it over) and returns it; the items stay in the list.
const LCLAIM =
  "local len = redis.call('LLEN', KEYS[1]) " +
  "local n = tonumber(redis.call('HGET', KEYS[2], 'n') or '-1') " +
  'if n < 0 then n = len elseif n > len then n = len end ' +
  "if n == 0 then redis.call('DEL', KEYS[2]) return {} end " +
  "redis.call('HSET', KEYS[2], 'owner', ARGV[1], 'n', n) " +
  "return redis.call('LRANGE', KEYS[1], 0, n - 1)"

// lsettle(): KEYS = list, claim hash, push targets...; ARGV = owner, one item count per target,
// then the items of every target in order. Removes the claimed head, appends the items and
// releases the claim, only while the claim is still the owner's. Items go in slices of 1000:
// unpack() of a large table overflows the Lua stack.
const LSETTLE =
  "if redis.call('HGET', KEYS[2], 'owner') ~= ARGV[1] then return 0 end " +
  "redis.call('LTRIM', KEYS[1], tonumber(redis.call('HGET', KEYS[2], 'n')), -1) " +
  "redis.call('DEL', KEYS[2]) " +
  'local pos = #KEYS ' +
  'for i = 3, #KEYS do ' +
  'local count = tonumber(ARGV[i - 1]) ' +
  'local j = 0 ' +
  'while j < count do ' +
  'local last = math.min(j + 1000, count) ' +
  "redis.call('RPUSH', KEYS[i], unpack(ARGV, pos + j, pos + last - 1)) " +
  'j = last end ' +
  'pos = pos + count end ' +
  'return 1'

// rpushCapped(): KEYS = list; ARGV = cap, then the items. Appends the leading items that fit
// under the cap and returns {pushed, length}. Items go in slices of 1000 (see LSETTLE).
const RPUSH_CAPPED =
  "local len = redis.call('LLEN', KEYS[1]) " +
  'local n = math.min(math.max(tonumber(ARGV[1]) - len, 0), #ARGV - 1) ' +
  'local j = 0 ' +
  'while j < n do ' +
  'local last = math.min(j + 1000, n) ' +
  "redis.call('RPUSH', KEYS[1], unpack(ARGV, j + 2, last + 1)) " +
  'j = last end ' +
  'return {n, len + n}'

// Redis key holding the id of a take() counter's current window.
const windowKey = key => `${key}:w`

class Ipc extends EventEmitter {
  constructor() {
    super()
    this.driver = null
    this.config = {}
    this._requests = new Map() // For memory driver response tracking
    this._subs = new Map() // For memory driver subscriptions
    this._redisBridges = new Map() // channel -> the single node-redis listener bridging to our EventEmitter
    this._lockOwners = new Map() // key -> owner token of a lock this process acquired without naming one
  }

  /**
   * ARCHITECTURE NOTE:
   * This module implements a "Primary-Replica" pattern for the 'memory' driver.
   * - The Primary process holds the 'Source of Truth' in local Maps.
   * - Workers communicate via IPC (process.send) to read/write to this central store.
   * This ensures state consistency across the cluster without needing Redis.
   */
  async init() {
    if (this.initialized) return
    this.initialized = true

    this.config = Odac.Config.ipc || {driver: 'memory'}

    // default MaxListeners is 10. If we have thousands of different channels, it's fine.
    // But if we attach many listeners to the "same" channel or event emitter, we might need more.
    // For Ipc (which extends EventEmitter), let's bump it up just in case.
    this.setMaxListeners(0) // Unlimited

    if (this.config.driver === 'redis') {
      await this._initRedis()
    } else {
      await this._initMemory()
    }
  }

  // --- Public API ---

  async set(key, value, ttl = 0) {
    if (this.config.driver === 'redis') {
      // node-redis v4+ takes SET options as an object; positional 'EX', ttl is ignored there.
      return ttl > 0 ? this.redis.set(key, JSON.stringify(value), {EX: ttl}) : this.redis.set(key, JSON.stringify(value))
    } else {
      return this._sendMemory('set', {key, value, ttl})
    }
  }

  async get(key) {
    if (this.config.driver === 'redis') {
      const val = await this.redis.get(key)
      return val ? JSON.parse(val) : null
    } else {
      return this._sendMemory('get', {key})
    }
  }

  async del(key) {
    if (this.config.driver === 'redis') {
      return this.redis.del(key)
    } else {
      return this._sendMemory('del', {key})
    }
  }

  // --- Atomic Counter Operations ---

  /**
   * Why: Atomically increment a numeric value. Essential for Write-Behind Cache counters
   * where concurrent workers must not cause lost updates (get→modify→set race).
   * Redis: INCRBYFLOAT. Memory: single-threaded Primary guarantees atomicity.
   *
   * A `ttl` makes the counter a fixed window: the expiry is set when the key is created and
   * not extended by later increments, so short-lived counters (rate limits) clean themselves up
   * instead of accumulating one key per client forever. A counter found without an expiry gets
   * one, so a key left behind without it (e.g. by an older version) still expires.
   *
   * The count is signed: a negative delta on a missing or expired key creates it below zero.
   * Use take() and giveBack() for a limit whose hits may be returned: a give-back sent with
   * incrBy cannot tell the window it belongs to from the one that replaced it.
   *
   * On Redis the increment and the expiry run as one script: as two commands, a crash or a
   * failed EXPIRE between them left a counter that never expired, which turned a login
   * throttle window into a permanent lockout.
   *
   * @param {string} key
   * @param {number} delta - Amount to add (can be negative)
   * @param {number} [ttl=0] - Seconds until a newly created counter expires; 0 keeps it forever
   * @returns {Promise<number>} New value after increment
   */
  async incrBy(key, delta, ttl = 0) {
    if (this.config.driver === 'redis') {
      if (!(ttl > 0)) return Number(await this.redis.incrByFloat(key, delta))
      return Number(await this.redis.eval(INCR_WITH_TTL, {keys: [key], arguments: [String(delta), String(Math.ceil(ttl))]}))
    }
    return this._sendMemory('incrBy', {key, delta, ttl})
  }

  /**
   * Why: Convenience wrapper. Flush logic needs to subtract flushed deltas atomically.
   */
  async decrBy(key, delta) {
    return this.incrBy(key, -delta)
  }

  /**
   * Takes one hit from a fixed-window limit, unless the window is already full.
   *
   * Why: a limiter that counts a hit before the work it guards (a login counted before its
   * password check, so concurrent requests cannot all pass the limit) must be able to return
   * hits that did not count. With incrBy, a return that lands after the window ended takes a
   * hit off the next window, and a refused request still adds to a full counter. take() refuses
   * a full window without changing it and names the window each hit went to, and giveBack()
   * returns a hit only to that window.
   *
   * The window opens with the first hit and lasts `ttl` seconds; later hits never extend it.
   * get(key) reads the count, so a limit can be checked without taking a hit.
   *
   * @param {string} key
   * @param {number} limit - Hits a window holds (positive integer)
   * @param {number} ttl - Window length in seconds (positive, finite)
   * @returns {Promise<{taken: boolean, count: number, window: string|null}>} taken is false when
   *   the window was full; count is the window's count after the call; window identifies it for
   *   giveBack() (null only when a full window carries no id).
   */
  async take(key, limit, ttl) {
    if (!Number.isInteger(limit) || limit < 1) throw new TypeError('Ipc.take(): limit must be a positive integer')
    if (!Number.isFinite(ttl) || ttl <= 0) throw new TypeError('Ipc.take(): ttl must be a positive number of seconds')
    const window = require('node:crypto').randomUUID()
    if (this.config.driver === 'redis') {
      const [taken, count, id] = await this.redis.eval(TAKE, {
        keys: [key, windowKey(key)],
        arguments: [String(limit), String(Math.ceil(ttl)), window]
      })
      return {taken: Number(taken) === 1, count: Number(count), window: id || null}
    }
    return this._sendMemory('take', {key, limit, ttl, window})
  }

  /**
   * Returns a hit taken with take(), if its window is still the current one.
   * Why: a hit returned after its window ended must not cancel one counted in the next window.
   * A window whose count reaches zero is closed, so the next take() opens a full one.
   * @param {string} key
   * @param {string} window - The window take() returned for the hit
   * @returns {Promise<boolean>} true if the hit was returned
   */
  async giveBack(key, window) {
    if (typeof window !== 'string' || window === '') return false
    if (this.config.driver === 'redis') {
      return Number(await this.redis.eval(GIVE_BACK, {keys: [key, windowKey(key)], arguments: [window]})) === 1
    }
    return this._sendMemory('giveBack', {key, window})
  }

  // --- Hash Operations ---

  /**
   * Why: Write-Behind Cache update coalescing stores pending column updates as hash fields.
   * Merge semantics: existing fields are overwritten, new fields are added (last-write-wins).
   * Redis: HSET key f1 v1 f2 v2. Memory: Object.assign into stored object.
   *
   * @param {string} key
   * @param {object} obj - Field-value pairs to merge
   * @returns {Promise<boolean>}
   */
  async hset(key, obj) {
    if (this.config.driver === 'redis') {
      const args = {}
      for (const [field, value] of Object.entries(obj)) {
        args[field] = JSON.stringify(value)
      }
      await this.redis.hSet(key, args)
      return true
    }
    return this._sendMemory('hset', {key, obj})
  }

  /**
   * Why: Flush reads all pending update fields for a row in one call.
   *
   * @param {string} key
   * @returns {Promise<object|null>} All field-value pairs, or null if key doesn't exist
   */
  async hgetall(key) {
    if (this.config.driver === 'redis') {
      const raw = await this.redis.hGetAll(key)
      if (!raw || Object.keys(raw).length === 0) return null
      const result = {}
      for (const [field, value] of Object.entries(raw)) {
        result[field] = JSON.parse(value)
      }
      return result
    }
    return this._sendMemory('hgetall', {key})
  }

  // --- List Operations ---

  /**
   * Why: Write-Behind Cache batch insert queue. Workers push rows to a shared list;
   * flush drains it to the database in a single INSERT.
   * Redis: RPUSH. Memory: Array.push on Primary.
   *
   * @param {string} key
   * @param {...*} items - Items to append
   * @returns {Promise<number>} New list length
   */
  async rpush(key, ...items) {
    if (this.config.driver === 'redis') {
      const serialized = items.map(i => JSON.stringify(i))
      return this.redis.rPush(key, serialized)
    }
    return this._sendMemory('rpush', {key, items})
  }

  /**
   * Appends the leading items that fit under `cap`, as one atomic step.
   * Why: a bounded queue checked with llen() and then filled with rpush() lets concurrent
   * producers all read the same length and together push far past the bound. Here the length
   * is read and the items appended in one step, so the list never exceeds `cap` through this
   * method; the caller decides what to do with the items that did not fit (`items.slice(pushed)`).
   * Redis: one Lua script. Memory: one action on the primary.
   *
   * @param {string} key
   * @param {number} cap - Largest list length to fill up to (integer >= 1)
   * @param {...*} items - Items to append, in order
   * @returns {Promise<{pushed: number, length: number}>} Items appended and the list length after
   * @throws {TypeError} When `cap` is not an integer >= 1.
   */
  async rpushCapped(key, cap, ...items) {
    if (!Number.isInteger(cap) || cap < 1) throw new TypeError('ODAC: Ipc.rpushCapped() cap must be an integer >= 1')
    if (this.config.driver === 'redis') {
      const [pushed, length] = await this.redis.eval(RPUSH_CAPPED, {
        keys: [key],
        arguments: [String(cap), ...items.map(i => JSON.stringify(i))]
      })
      return {pushed: Number(pushed), length: Number(length)}
    }
    return this._sendMemory('rpushCapped', {key, cap, items})
  }

  /**
   * Why: Flush reads queued rows before writing them to the database.
   *
   * @param {string} key
   * @param {number} start - Start index (0-based, inclusive)
   * @param {number} stop - End index (inclusive, -1 for last element)
   * @returns {Promise<Array>} Elements in range
   */
  async lrange(key, start, stop) {
    if (this.config.driver === 'redis') {
      const raw = await this.redis.lRange(key, start, stop)
      return raw.map(i => JSON.parse(i))
    }
    return this._sendMemory('lrange', {key, start, stop})
  }

  /**
   * Why: WriteBuffer checks whether a full insert queue has drained without copying it.
   * @param {string} key
   * @returns {Promise<number>} List length (0 when missing)
   */
  async llen(key) {
    if (this.config.driver === 'redis') return this.redis.lLen(key)
    return this._sendMemory('llen', {key})
  }

  /**
   * Keeps only the elements from `start` to `stop` (inclusive; negative counts from the end).
   * Why: bounds lists that only grow, such as the write buffer's dead letters: `ltrim(key, -n, -1)`
   * keeps the newest n. Redis: LTRIM. Memory: slice on Primary.
   * @param {string} key
   * @param {number} start
   * @param {number} stop
   * @returns {Promise<boolean>}
   */
  async ltrim(key, start, stop) {
    if (this.config.driver === 'redis') {
      await this.redis.lTrim(key, start, stop)
      return true
    }
    return this._sendMemory('ltrim', {key, start, stop})
  }

  /**
   * Why: Atomic read-and-clear for queue flush. Prevents data loss caused by
   * non-atomic lrange() + del() where new rpush() arrivals between the two
   * calls would be silently deleted. Redis: MULTI/EXEC pipeline.
   * Memory: single-threaded Primary guarantees atomicity.
   *
   * @param {string} key
   * @returns {Promise<Array>} All elements that were in the list
   */
  async lrangeAndDel(key) {
    if (this.config.driver === 'redis') {
      const results = await this.redis.multi().lRange(key, 0, -1).del(key).exec()
      const raw = results[0]
      if (!raw || !Array.isArray(raw)) return []
      return raw.map(i => JSON.parse(i))
    }
    return this._sendMemory('lrangeAndDel', {key})
  }

  /**
   * Claims the items at the head of a list for processing, without removing them.
   *
   * Why: a consumer that drains a list (lrangeAndDel) holds the only copy of its items until
   * it has handled them; if it crashes, or a call to put some back fails, they are gone, and a
   * snapshot of the list taken meanwhile misses them. Claimed items stay in the list until
   * lsettle() removes them in the same step that stores the outcome, so the list always holds
   * every item not yet settled. The claim records the owner and the number of items claimed;
   * items appended later are not part of it.
   *
   * A claim left by an earlier owner (a consumer that crashed) is taken over: the same items are
   * returned and the earlier owner's lsettle() no longer applies. Processing is therefore
   * at-least-once. Callers serialise consumers of one list (WriteBuffer holds its flush lock), so
   * a claim is only taken over from an owner that crashed or lost that lock.
   *
   * @param {string} key - The list
   * @param {string} claimKey - Where the claim is kept
   * @param {string} owner - Token identifying this consumer
   * @returns {Promise<Array>} The claimed items (empty when the list is empty)
   */
  async lclaim(key, claimKey, owner) {
    if (this.config.driver === 'redis') {
      const raw = await this.redis.eval(LCLAIM, {keys: [key, claimKey], arguments: [String(owner)]})
      return (raw || []).map(i => JSON.parse(i))
    }
    return this._sendMemory('lclaim', {key, claimKey, owner: String(owner)})
  }

  /**
   * Settles a claim: removes the claimed items from the list, appends `pushes` and releases the
   * claim, as one atomic step.
   * Why: storing the outcome (items to retry, items set aside) and removing the claimed items in
   * separate calls loses items, or keeps them twice, when the consumer stops between them.
   * @param {string} key - The list given to lclaim()
   * @param {string} claimKey - The claim key given to lclaim()
   * @param {string} owner - The owner given to lclaim()
   * @param {Object<string, Array>} [pushes] - Items to append, by list key (the claimed list included)
   * @returns {Promise<boolean>} false when the claim is no longer this owner's (nothing changed)
   */
  async lsettle(key, claimKey, owner, pushes = {}) {
    const targets = Object.entries(pushes).filter(([, items]) => items.length > 0)
    if (this.config.driver === 'redis') {
      const args = [String(owner), ...targets.map(([, items]) => String(items.length))]
      for (const [, items] of targets) for (const item of items) args.push(JSON.stringify(item))
      const keys = [key, claimKey, ...targets.map(([target]) => target)]
      return Number(await this.redis.eval(LSETTLE, {keys, arguments: args})) === 1
    }
    return this._sendMemory('lsettle', {key, claimKey, owner: String(owner), pushes: Object.fromEntries(targets)})
  }

  // --- Set Operations ---

  /**
   * Why: WriteBuffer maintains index sets (e.g., 'wb:idx:counters') to track which keys
   * have pending data. Avoids expensive SCAN/KEYS pattern matching on flush.
   *
   * @param {string} key
   * @param {...string} members
   * @returns {Promise<number>} Number of members added
   */
  async sadd(key, ...members) {
    if (this.config.driver === 'redis') {
      return this.redis.sAdd(key, members)
    }
    return this._sendMemory('sadd', {key, members})
  }

  /**
   * Why: Flush iterates all tracked keys in an index set to drain pending data.
   *
   * @param {string} key
   * @returns {Promise<Array<string>>} All members
   */
  async smembers(key) {
    if (this.config.driver === 'redis') {
      return this.redis.sMembers(key)
    }
    return this._sendMemory('smembers', {key})
  }

  /**
   * Why: After flushing a counter/update/queue key, remove it from the tracking index.
   *
   * @param {string} key
   * @param {...string} members
   * @returns {Promise<number>} Number of members removed
   */
  async srem(key, ...members) {
    if (this.config.driver === 'redis') {
      return this.redis.sRem(key, members)
    }
    return this._sendMemory('srem', {key, members})
  }

  // --- Distributed Lock ---

  /**
   * Why: Horizontal scaling requires exactly ONE server to run flush at a time.
   * Redis: SET NX EX (atomic test-and-set with TTL). Memory: Primary-local entry.
   * TTL prevents deadlocks if the lock holder crashes mid-flush. The stored owner token lets
   * the holder release or extend only its own lock: without it, a holder that outlived the TTL
   * would delete the lock a second process had acquired meanwhile.
   *
   * Without an owner, a random token is generated and remembered by this process, so the
   * documented lock(key) ... unlock(key) pattern is ownership-checked too.
   *
   * @param {string} key
   * @param {number} [ttl=10] - Lock time-to-live in seconds
   * @param {string} [owner] - Token identifying the holder
   * @returns {Promise<boolean>} true if lock acquired
   */
  async lock(key, ttl = 10, owner) {
    const token = owner === undefined ? require('node:crypto').randomUUID() : String(owner)
    let acquired
    if (this.config.driver === 'redis') {
      acquired = (await this.redis.set(key, token, {NX: true, EX: ttl})) === 'OK'
    } else {
      acquired = await this._sendMemory('lock', {key, ttl, owner: token})
    }
    if (acquired && owner === undefined) this._lockOwners.set(key, token)
    return acquired
  }

  /**
   * Why: Release a lock after the critical section so the next holder can proceed.
   * The lock is released only if it is still held by `owner` (or, without one, by this
   * process's lock(key) call). A holder that outlived its TTL therefore cannot delete the lock
   * another process acquired meanwhile. Use forceUnlock() to break a stale lock.
   * @returns {Promise<boolean>} true if a lock was released
   */
  async unlock(key, owner) {
    if (owner === undefined) {
      owner = this._lockOwners.get(key)
      if (owner === undefined) return false
      this._lockOwners.delete(key)
    }
    if (this.config.driver === 'redis') {
      const script = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"
      return Number(await this.redis.eval(script, {keys: [key], arguments: [String(owner)]})) === 1
    }
    return this._sendMemory('unlock', {key, owner: String(owner)})
  }

  /**
   * Removes a lock whoever holds it.
   * Why: breaking a stale lock is a deliberate act (e.g. the final flush at shutdown), never
   * the side effect of an unlock() without an owner.
   * @returns {Promise<boolean>} true if a lock was removed
   */
  async forceUnlock(key) {
    this._lockOwners.delete(key)
    const removed = await this.del(key) // memory: boolean, redis: count
    return removed === true || Number(removed) > 0
  }

  /**
   * Why: Lets a long-running holder keep its lock alive instead of losing it at the TTL.
   * @returns {Promise<boolean>} false if the lock is no longer held by `owner`
   */
  async extendLock(key, owner, ttl = 10) {
    if (owner === undefined) owner = this._lockOwners.get(key)
    if (owner === undefined) return false
    if (this.config.driver === 'redis') {
      const script = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end"
      return Number(await this.redis.eval(script, {keys: [key], arguments: [String(owner), String(ttl)]})) === 1
    }
    return this._sendMemory('extendLock', {key, ttl, owner: String(owner)})
  }

  async publish(channel, message) {
    if (this.config.driver === 'redis') {
      return this.redis.publish(channel, JSON.stringify(message))
    } else {
      return this._sendMemory('publish', {channel, message})
    }
  }

  /**
   * A single channel may carry several independent consumers (e.g. a long-lived stats
   * listener and a short-lived ack listener on the same stream). The callback reference
   * is what tells them apart, so both drivers key subscriptions on it and both must be
   * able to remove one without disturbing the others.
   *
   * @param {string} channel
   * @param {function} callback
   * @returns {Promise<{channel: string, callback: function, unsubscribe: function}>} Handle
   *   that removes only this subscription, so callers need not retain the callback themselves.
   */
  async subscribe(channel, callback) {
    if (typeof callback !== 'function') {
      throw new TypeError(`Odac.Ipc.subscribe('${channel}') requires a callback function.`)
    }

    if (this.config.driver === 'redis') {
      if (!this.subRedis) {
        this.subRedis = this.redis.duplicate()
        await this.subRedis.connect()
      }
      // node-redis v4+ delivers messages to a per-channel listener passed to subscribe();
      // it does not emit a client-wide 'message' event. We register exactly one bridge
      // listener per channel and fan out locally, so removing one consumer never tears
      // down the Redis subscription the other consumers still depend on.
      if (!this._redisBridges.has(channel)) {
        const bridge = raw => {
          let message
          try {
            message = JSON.parse(raw)
          } catch (err) {
            console.error('[Odac Ipc] Failed to parse message on channel "' + channel + '":', err)
            return
          }
          for (const listener of this.listeners(channel)) this._deliver(channel, listener, message)
        }
        this._redisBridges.set(channel, bridge)
        try {
          await this.subRedis.subscribe(channel, bridge)
        } catch (err) {
          this._redisBridges.delete(channel)
          throw err
        }
      }
      this.on(channel, callback)
    } else {
      // Memory driver subscription
      if (!this._subs.has(channel)) {
        this._subs.set(channel, new Set())
        // Inform main process that this worker is subscribed
        this._sendMemory('subscribe', {channel})
      }
      this._subs.get(channel).add(callback)
    }

    return {channel, callback, unsubscribe: () => this.unsubscribe(channel, callback)}
  }

  /**
   * Removes a single subscription. Other consumers of the same channel keep receiving
   * messages; the underlying Redis/Primary subscription is torn down only once the last
   * consumer is gone.
   */
  async unsubscribe(channel, callback) {
    if (typeof callback !== 'function') {
      // Without a callback there is no way to know which consumer is leaving, so we
      // refuse to guess: silently dropping the call leaks the listener, and dropping
      // every listener would kill co-tenants on the channel.
      console.warn(
        `[Odac Ipc] unsubscribe('${channel}') was called without a callback and did nothing. ` +
          `Pass the callback (or the handle returned by subscribe()) to remove one subscription, ` +
          `or call unsubscribeAll('${channel}') to remove every subscription on the channel. ` +
          `This call will throw in the next major version.`
      )
      return
    }

    if (this.config.driver === 'redis') {
      this.removeListener(channel, callback)
      // If no more listeners for this channel, unsubscribe from redis to save resources
      if (this.listenerCount(channel) === 0) {
        await this._teardownRedisChannel(channel)
      }
    } else {
      const callbacks = this._subs.get(channel)
      if (!callbacks || !callbacks.delete(callback)) return
      if (callbacks.size === 0) {
        this._subs.delete(channel)
        this._sendMemory('unsubscribe', {channel})
      }
    }
  }

  /**
   * Removes every subscription on a channel. Kept separate from unsubscribe() so that
   * tearing down a shared channel is always a deliberate act, never an accident.
   */
  async unsubscribeAll(channel) {
    if (this.config.driver === 'redis') {
      this.removeAllListeners(channel)
      await this._teardownRedisChannel(channel)
    } else {
      if (this._subs.delete(channel)) {
        this._sendMemory('unsubscribe', {channel})
      }
    }
  }

  async _teardownRedisChannel(channel) {
    const bridge = this._redisBridges.get(channel)
    if (!bridge) return
    this._redisBridges.delete(channel)
    if (this.subRedis) await this.subRedis.unsubscribe(channel, bridge)
  }

  // --- Drivers ---

  async _initRedis() {
    try {
      const Redis = require('redis')
      this.redis = Redis.createClient(Odac.Config.database?.redis?.[this.config.redis || 'default'] || {})
      await this.redis.connect()
    } catch (e) {
      // quit() on a client that never connected does not settle, so close() must not see it.
      this.redis = null
      if (e.code === 'MODULE_NOT_FOUND') {
        throw new Error('IPC Redis driver requires the "redis" package. Run: npm install redis')
      }
      throw e
    }
  }

  async _initMemory() {
    if (cluster.isPrimary) {
      if (!this._memoryStore) this._memoryStore = new Map()
      if (!this._memorySubs) this._memorySubs = new Map()

      // PREVENT DUPLICATE LISTENERS via Global References
      // If Ipc is reloaded (hot-reload), the old listener remains on 'cluster' (global).
      // We must remove it before adding a new one.

      if (global.__odac_ipc_message_handler) {
        cluster.removeListener('message', global.__odac_ipc_message_handler)
      }
      if (global.__odac_ipc_exit_handler) {
        cluster.removeListener('exit', global.__odac_ipc_exit_handler)
      }

      const messageHandler = (worker, msg) => {
        if (msg && msg.type && msg.type.startsWith('ipc:')) {
          this._handlePrimaryMessage(worker, msg)
        }
      }

      const exitHandler = worker => {
        // Cleanup worker subscriptions on exit
        for (const [channel, workers] of this._memorySubs) {
          workers.delete(worker.id)
          if (workers.size === 0) {
            this._memorySubs.delete(channel)
          }
        }
      }

      // Save references globally
      global.__odac_ipc_message_handler = messageHandler
      global.__odac_ipc_exit_handler = exitHandler

      cluster.on('message', messageHandler)
      cluster.on('exit', exitHandler)

      this._startGarbageCollector()
    } else {
      process.on('message', msg => {
        if (msg && msg.type === 'ipc:response') {
          const req = this._requests.get(msg.id)
          // If request exists (hasn't timed out yet)
          if (req) {
            clearTimeout(req.timeout) // Stop the timeout timer
            req.resolve(msg.data)
            this._requests.delete(msg.id)
          }
        } else if (msg && msg.type === 'ipc:message') {
          // Pub/Sub message received from Primary
          const subs = this._subs.get(msg.channel)
          if (subs) {
            for (const cb of subs) this._deliver(msg.channel, cb, msg.message)
          }
        }
      })
    }
  }

  /**
   * Invokes one subscriber callback in isolation.
   *
   * Why: callbacks are user code running inside the worker's process 'message'
   * listener (memory) or the Redis bridge. A throw would escape as an uncaught
   * exception and a rejection as an unhandled rejection; either terminates the
   * worker and every connection on it. Containing it also keeps one faulty
   * consumer from starving its co-tenants on the channel.
   */
  _deliver(channel, callback, message) {
    const report = err =>
      console.error(JSON.stringify({level: 'ERROR', message: `Ipc subscriber on "${channel}" failed`, error: err?.message ?? String(err)}))
    try {
      const result = callback(message)
      if (result && typeof result.then === 'function') result.then(undefined, report)
    } catch (err) {
      report(err)
    }
  }

  _sendMemory(action, payload) {
    if (cluster.isPrimary) {
      // If used from primary directly (rare but possible)
      // Logic would be direct call to _handlePrimaryMessage logic essentially,
      // but simpler. For now, assuming IPC is mostly used by workers.
      // If primary uses it, we should implement direct store access.
      return this._handleDirectPrimaryCall(action, payload)
    }

    return new Promise((resolve, reject) => {
      const id = require('node:crypto').randomUUID()
      if (action !== 'subscribe' && action !== 'publish' && action !== 'unsubscribe') {
        // Only wait for response for data ops
        const timeout = setTimeout(() => {
          if (this._requests.has(id)) {
            this._requests.delete(id)
            reject(new Error(`IPC request timed out: ${action}`))
          }
        }, 5000)

        this._requests.set(id, {resolve, reject, timeout})
      } else {
        resolve() // Pub/Sub/Unsub doesn't wait for ack
      }
      process.send({type: `ipc:${action}`, id, ...payload})
    })
  }

  // Calls made on the primary itself (cron jobs) must see the same semantics as workers, whose
  // values cross process.send() as JSON: get() used to return the stored object itself, so a
  // caller mutating it changed the cache for everyone.
  _handleDirectPrimaryCall(action, payload) {
    return copy(this._executePrimaryAction(action, copy(payload)))
  }

  /**
   * Why: Single source of truth for all memory-driver operations.
   * Both _handlePrimaryMessage (worker→primary) and _handleDirectPrimaryCall (primary self-call)
   * funnel through this method, eliminating logic duplication.
   */
  _executePrimaryAction(action, msg) {
    switch (action) {
      case 'set': {
        const expireAt = msg.ttl > 0 ? Date.now() + msg.ttl * 1000 : Infinity
        this._memoryStore.set(msg.key, {value: msg.value, expireAt})
        return true
      }
      case 'get': {
        const data = this._memoryStore.get(msg.key)
        if (!data) return null
        if (data.expireAt !== Infinity && Date.now() > data.expireAt) {
          this._memoryStore.delete(msg.key)
          return null
        }
        return data.value
      }
      case 'del':
        return this._memoryStore.delete(msg.key)

      // --- Atomic Counter ---
      case 'incrBy': {
        let data = this._memoryStore.get(msg.key)
        if (!data || (data.expireAt !== Infinity && Date.now() > data.expireAt)) {
          data = {value: 0, expireAt: Infinity}
        }
        // Same rule as the Redis script: a counter without an expiry gets the window's.
        if (msg.ttl > 0 && data.expireAt === Infinity) data.expireAt = Date.now() + msg.ttl * 1000
        data.value = (typeof data.value === 'number' ? data.value : 0) + msg.delta
        this._memoryStore.set(msg.key, data)
        return data.value
      }

      // --- Fixed-window limit (same rules as the TAKE / GIVE_BACK scripts) ---
      case 'take': {
        const now = Date.now()
        let data = this._memoryStore.get(msg.key)
        if (data && data.expireAt !== Infinity && now > data.expireAt) data = null
        const count = data && typeof data.value === 'number' ? data.value : 0
        if (count >= msg.limit) return {taken: false, count, window: data.window ?? null}
        if (count <= 0) {
          data = {value: 1, expireAt: now + msg.ttl * 1000, window: msg.window}
        } else {
          if (data.expireAt === Infinity) data.expireAt = now + msg.ttl * 1000
          data.window ??= msg.window
          data.value = count + 1
        }
        this._memoryStore.set(msg.key, data)
        return {taken: true, count: data.value, window: data.window}
      }
      case 'giveBack': {
        const data = this._memoryStore.get(msg.key)
        if (!data || data.window !== msg.window) return false
        if (data.expireAt !== Infinity && Date.now() > data.expireAt) return false
        data.value -= 1
        if (data.value <= 0) this._memoryStore.delete(msg.key)
        return true
      }

      // --- Hash ---
      case 'hset': {
        const data = this._memoryStore.get(msg.key) || {value: {}, expireAt: Infinity}
        if (typeof data.value !== 'object' || data.value === null || Array.isArray(data.value)) {
          data.value = {}
        }
        Object.assign(data.value, msg.obj)
        this._memoryStore.set(msg.key, data)
        return true
      }
      case 'hgetall': {
        const data = this._memoryStore.get(msg.key)
        if (!data || typeof data.value !== 'object' || Array.isArray(data.value)) return null
        return {...data.value}
      }

      // --- List ---
      case 'rpush': {
        const data = this._memoryStore.get(msg.key) || {value: [], expireAt: Infinity}
        if (!Array.isArray(data.value)) data.value = []
        data.value.push(...msg.items)
        this._memoryStore.set(msg.key, data)
        return data.value.length
      }
      case 'rpushCapped': {
        const data = this._memoryStore.get(msg.key)
        const length = data && Array.isArray(data.value) ? data.value.length : 0
        const pushed = Math.min(Math.max(msg.cap - length, 0), msg.items.length)
        if (pushed === 0) return {pushed, length}
        const entry = data && Array.isArray(data.value) ? data : {value: [], expireAt: Infinity}
        for (let i = 0; i < pushed; i++) entry.value.push(msg.items[i])
        this._memoryStore.set(msg.key, entry)
        return {pushed, length: entry.value.length}
      }
      case 'lrange': {
        const data = this._memoryStore.get(msg.key)
        if (!data || !Array.isArray(data.value)) return []
        return msg.stop === -1 ? data.value.slice(msg.start) : data.value.slice(msg.start, msg.stop + 1)
      }
      case 'llen': {
        const data = this._memoryStore.get(msg.key)
        return data && Array.isArray(data.value) ? data.value.length : 0
      }
      case 'ltrim': {
        const data = this._memoryStore.get(msg.key)
        if (!data || !Array.isArray(data.value)) return true
        const length = data.value.length
        const start = Math.max(0, msg.start < 0 ? length + msg.start : msg.start)
        const stop = Math.min(length - 1, msg.stop < 0 ? length + msg.stop : msg.stop)
        if (start > stop) this._memoryStore.delete(msg.key)
        else data.value = data.value.slice(start, stop + 1)
        return true
      }
      case 'lrangeAndDel': {
        const data = this._memoryStore.get(msg.key)
        if (!data || !Array.isArray(data.value)) return []
        const items = data.value
        this._memoryStore.delete(msg.key)
        return items
      }

      case 'lclaim': {
        const data = this._memoryStore.get(msg.key)
        const list = data && Array.isArray(data.value) ? data.value : []
        const claim = this._memoryStore.get(msg.claimKey)?.value
        const n = Math.min(claim ? claim.n : list.length, list.length)
        if (n === 0) {
          this._memoryStore.delete(msg.claimKey)
          return []
        }
        this._memoryStore.set(msg.claimKey, {value: {owner: msg.owner, n}, expireAt: Infinity})
        return list.slice(0, n)
      }
      case 'lsettle': {
        const claim = this._memoryStore.get(msg.claimKey)?.value
        if (!claim || claim.owner !== msg.owner) return false
        const data = this._memoryStore.get(msg.key)
        if (data && Array.isArray(data.value)) {
          data.value.splice(0, claim.n)
          if (data.value.length === 0) this._memoryStore.delete(msg.key)
        }
        this._memoryStore.delete(msg.claimKey)
        for (const [target, items] of Object.entries(msg.pushes)) {
          const entry = this._memoryStore.get(target) || {value: [], expireAt: Infinity}
          if (!Array.isArray(entry.value)) entry.value = []
          for (const item of items) entry.value.push(item)
          this._memoryStore.set(target, entry)
        }
        return true
      }

      // --- Set ---
      // Members live in a Set: membership checks were Array.includes/indexOf, O(n) per member.
      case 'sadd': {
        let data = this._memoryStore.get(msg.key)
        if (!data || !(data.value instanceof Set)) {
          data = {value: new Set(), expireAt: Infinity}
          this._memoryStore.set(msg.key, data)
        }
        const before = data.value.size
        for (const m of msg.members) data.value.add(m)
        return data.value.size - before
      }
      case 'smembers': {
        const data = this._memoryStore.get(msg.key)
        return data && data.value instanceof Set ? [...data.value] : []
      }
      case 'srem': {
        const data = this._memoryStore.get(msg.key)
        if (!data || !(data.value instanceof Set)) return 0
        let removed = 0
        for (const m of msg.members) if (data.value.delete(m)) removed++
        return removed
      }

      // --- Lock ---
      case 'lock': {
        const existing = this._memoryStore.get(msg.key)
        if (existing && existing.expireAt > Date.now()) return false
        const expireAt = Date.now() + (msg.ttl || 10) * 1000
        this._memoryStore.set(msg.key, {value: msg.owner ?? '1', expireAt})
        return true
      }
      case 'unlock': {
        const existing = this._memoryStore.get(msg.key)
        if (!existing || existing.expireAt <= Date.now() || existing.value !== msg.owner) return false
        this._memoryStore.delete(msg.key)
        return true
      }
      case 'extendLock': {
        const existing = this._memoryStore.get(msg.key)
        if (!existing || existing.expireAt <= Date.now() || existing.value !== msg.owner) return false
        existing.expireAt = Date.now() + (msg.ttl || 10) * 1000
        return true
      }

      // --- Pub/Sub ---
      case 'publish': {
        const workers = this._memorySubs.get(msg.channel)
        if (workers) {
          for (const wId of workers) {
            sendToWorker(cluster.workers[wId], {type: 'ipc:message', channel: msg.channel, message: msg.message})
          }
        }
        // Subscribers on the primary itself (cron jobs) have no worker id to be registered
        // under; they are served from the primary's own subscription map. Delivery is
        // deferred and the message copied, matching what a worker receives.
        const local = this._subs.get(msg.channel)
        if (local && local.size > 0) {
          const message = copy(msg.message)
          setImmediate(() => {
            for (const cb of local) this._deliver(msg.channel, cb, message)
          })
        }
        return undefined
      }
      case 'subscribe': {
        if (!this._memorySubs.has(msg.channel)) {
          this._memorySubs.set(msg.channel, new Set())
        }
        // msg.workerId is set by _handlePrimaryMessage for worker context
        if (msg.workerId) this._memorySubs.get(msg.channel).add(msg.workerId)
        return undefined
      }
      case 'unsubscribe': {
        if (this._memorySubs.has(msg.channel)) {
          this._memorySubs.get(msg.channel).delete(msg.workerId)
          if (this._memorySubs.get(msg.channel).size === 0) {
            this._memorySubs.delete(msg.channel)
          }
        }
        return undefined
      }
    }
    return null
  }

  _startGarbageCollector() {
    // Run every 5 minutes.
    // This is "lazy enough" not to impact CPU, but frequent enough to free memory.
    const interval = setInterval(
      () => {
        try {
          const now = Date.now()
          for (const [key, data] of this._memoryStore) {
            if (data.expireAt !== Infinity && now > data.expireAt) {
              this._memoryStore.delete(key)
            }
          }
        } catch (e) {
          console.error('[Odac IPC GC Error]', e)
        }
      },
      5 * 60 * 1000
    )

    // Allow process to exit even if this interval is running
    interval.unref()
  }

  /**
   * Tears down IPC resources. For Redis driver, disconnects clients.
   * For memory driver, clears stores and removes cluster listeners.
   */
  async close() {
    if (this.config.driver === 'redis') {
      for (const channel of this._redisBridges.keys()) this.removeAllListeners(channel)
      this._redisBridges.clear()
      if (this.subRedis) {
        await this.subRedis.quit().catch(() => {})
        this.subRedis = null
      }
      if (this.redis) {
        await this.redis.quit().catch(() => {})
        this.redis = null
      }
    } else if (cluster.isPrimary) {
      if (global.__odac_ipc_message_handler) {
        cluster.removeListener('message', global.__odac_ipc_message_handler)
        global.__odac_ipc_message_handler = null
      }
      if (global.__odac_ipc_exit_handler) {
        cluster.removeListener('exit', global.__odac_ipc_exit_handler)
        global.__odac_ipc_exit_handler = null
      }
      if (this._memoryStore) this._memoryStore.clear()
      if (this._memorySubs) this._memorySubs.clear()
    } else {
      // Worker: reject all pending requests so they don't hang
      for (const req of this._requests.values()) {
        clearTimeout(req.timeout)
        req.reject(new Error('IPC shutting down'))
      }
      this._requests.clear()
      this._subs.clear()
    }
    this.initialized = false
  }

  _handlePrimaryMessage(worker, msg) {
    const action = msg.type.replace('ipc:', '')

    // Inject worker context for subscribe/unsubscribe
    if (action === 'subscribe' || action === 'unsubscribe') {
      msg.workerId = worker.id
    }

    const response = this._executePrimaryAction(action, msg)

    if (msg.id) {
      sendToWorker(worker, {type: 'ipc:response', id: msg.id, data: response})
    }
  }
}

module.exports = new Ipc()
