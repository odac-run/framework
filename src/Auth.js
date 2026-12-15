const nodeCrypto = require('crypto')
const Hook = require('./Hook.js')
const Lang = require('./Lang.js')
const {ipScope} = require('./Request/IpScope.js')
const ROTATED_TOKEN_EPOCH_THRESHOLD_MS = 31536000000
// Window after rotation during which the old token can still recover a lost
// rotation response (one-shot). Shorter = smaller replay surface; too short
// breaks legitimate retries on flaky mobile networks (stall + retry ≈ 10-20s).
const TOKEN_ROTATION_GRACE_PERIOD_MS = 30 * 1000
const TOKEN_SWEEP_INTERVAL_MS = 60 * 60 * 1000
const TOKEN_SWEEP_BOOT_DELAY_MS = 5 * 60 * 1000
// Password login throttling defaults (see #loginThrottleKeys).
const LOGIN_WINDOW_SECONDS = 15 * 60
const LOGIN_MAX_ATTEMPTS = 5
const LOGIN_MAX_ATTEMPTS_PER_IP = 50
// hostname or IPv4 with optional port, or a bracketed IPv6 literal with optional port. Anything
// else (userinfo `@`, paths, whitespace) could redirect a generated absolute URL elsewhere.
const SAFE_HOST = /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i
// SQLite fills CURRENT_TIMESTAMP defaults with UTC text that has no zone ('2026-11-11 10:00:00'),
// which Date parses as local time. Rows written by earlier versions still carry such values.
const SQL_UTC_TEXT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/

/**
 * Milliseconds since the epoch for a timestamp column as returned by any supported driver.
 * Why: a zoneless SQLite text default read as local time made every token look hours old
 * east of UTC, so the first request after login rotated immediately.
 * @param {Date|number|string} value
 * @returns {number}
 */
function toMillis(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  if (typeof value === 'string' && SQL_UTC_TEXT.test(value)) return Date.parse(value.replace(' ', 'T') + 'Z')
  return new Date(value).getTime()
}

class Auth {
  #magicError = undefined
  #odac = null
  #request = null
  #table = null
  #token = null
  // True once the cookie-token lookup ran for this request. Cookies are
  // immutable for a request's lifetime, so a failed lookup cannot change
  // outcome and must not be repeated at every check() call site.
  #tokenChecked = false
  #user = null
  static #migrationCache = new Set()
  // First sweep fires ~5 minutes after boot, then once per interval, driven by
  // live traffic. The boot delay keeps short-lived processes (tests, scripts)
  // from sweeping, while frequently-restarted servers (dev sync) still get a
  // sweep instead of resetting a full interval on every restart.
  static #lastTokenSweep = Date.now() - TOKEN_SWEEP_INTERVAL_MS + TOKEN_SWEEP_BOOT_DELAY_MS

  /**
   * @param {object} request The request this instance authenticates.
   * @param {object} [odac] The request's Odac instance, handed to `hook/auth.js` handlers.
   */
  constructor(request, odac = null) {
    this.#request = request
    this.#odac = odac
  }

  #validateInput(where) {
    if (!where || typeof where !== 'object') return false
    for (const key in where) {
      const value = where[key]
      if (value instanceof Promise) continue
      if (typeof value !== 'string' && typeof value !== 'number') return false
    }
    return true
  }

  async check(where) {
    if (!Odac.Config.auth) Odac.Config.auth = {}
    this.#table = Odac.Config.auth.table || 'users'
    if (!this.#table) return false
    if (where) {
      if (!this.#validateInput(where)) return false

      let query = Odac.DB[this.#table]

      if (!query) {
        console.error('Odac Auth Error: Database not configured.')
        return false
      }

      // Resolve input promises upfront to avoid side effects and race conditions
      const criteria = {}
      const keys = Object.keys(where)

      if (keys.length === 0) return false

      for (const key of keys) {
        criteria[key] = where[key] instanceof Promise ? await where[key] : where[key]
      }

      const secretFields = Auth.#secretFields()
      const identityKeys = keys.filter(key => !secretFields.includes(key))
      const secretKeys = keys.filter(key => secretFields.includes(key))

      // Secrets are never sent to the database: the row is located by its identity
      // fields alone and the secret is verified against the stored hash in-process.
      if (identityKeys.length === 0) return false
      for (const key of identityKeys) query = query.where(key, criteria[key])

      const candidates = (await query) || []
      let verified = false

      for (const user of candidates) {
        const result = await this.#matchCredentials(user, criteria, identityKeys, secretKeys)
        if (result.verified) verified = true
        if (!result.match) continue
        await Promise.all(result.legacyKeys.map(key => this.#upgradeLegacyHash(user, key, criteria[key])))
        return user
      }

      // Unknown identities would otherwise answer without running scrypt, revealing which
      // accounts exist through response time.
      if (secretKeys.length > 0 && !verified) await Odac.Var(await Auth.#dummyHash()).hashCheckAsync(String(criteria[secretKeys[0]]))

      return false
    } else if (this.#user) {
      return true
    } else {
      // Negative cache: a failed token lookup is final for this request.
      // (A mid-request login sets #user, which the branch above serves.)
      if (this.#tokenChecked) return false
      this.#tokenChecked = true

      // Checking for token
      let odac_x = this.#request.cookie('odac_x')
      let odac_y = this.#request.cookie('odac_y')
      let browser = this.#request.header('user-agent')

      // Cookie values are client-controlled and may parse as JSON objects; only strings are
      // tokens, so an object never reaches the query as a binding.
      if (typeof odac_x !== 'string' || typeof odac_y !== 'string' || !odac_x || !odac_y || !browser) return false

      const tokenTable = Odac.Config.auth.token || 'odac_auth'
      const primaryKey = Odac.Config.auth.key || 'id'

      // Code First Migration: Ensure token table exists and clean up old tokens
      try {
        if (!Auth.#migrationCache.has(tokenTable)) {
          await this.#ensureTokenTableV2(tokenTable)
          Auth.#migrationCache.add(tokenTable)
        }
      } catch (e) {
        console.error('Odac Auth Error: Failed to ensure token table exists:', e.message)
      }

      // Query token by its unique public identifier only.
      // User-Agent is validated as a heuristic signal below (see #detectAnomaly),
      // not as a hard WHERE key, so that a legitimate browser update doesn't
      // silently orphan the row.
      let sql_token = await Odac.DB[tokenTable].where('token_x', odac_x)

      if (!sql_token || sql_token.length !== 1) return false

      // Verify the secret. New tokens are SHA-256 (fast, high-entropy);
      // legacy scrypt tokens are still accepted and upgraded on next rotation.
      if (!(await this.#verifyToken(sql_token[0].token_y, odac_y))) return false

      // Session hijack / stale-session heuristics.
      // On a strong anomaly (OS/browser change, version downgrade or implausible
      // jump, or a moved IP paired with a UA/language mismatch) drop the token.
      const acceptLanguage = this.#request.header('accept-language')
      const anomaly = this.#detectAnomaly(sql_token[0], browser, this.#request.ip, acceptLanguage)
      if (anomaly) {
        await Odac.DB[tokenTable].where('id', sql_token[0].id).delete()
        return false
      }

      // In-place hash upgrade: once a legacy scrypt token verifies, rehash the
      // same secret with SHA-256 so every subsequent request skips the
      // expensive scrypt path — including setups where rotation never fires
      // (rotation disabled, WebSocket-only clients). The cookie value is
      // unchanged, so no new cookies are needed.
      if (sql_token[0].token_y.startsWith('$scrypt$')) {
        Odac.DB[tokenTable]
          .where('id', sql_token[0].id)
          .update({token_y: this.#hashToken(odac_y)})
          .catch(() => {})
      }

      // One-time backfill for rows created before the accept_language column
      // existed, so the IP+language rule gains its baseline without waiting
      // for a rotation or activity update.
      if (sql_token[0].accept_language == null && acceptLanguage) {
        Odac.DB[tokenTable]
          .where('id', sql_token[0].id)
          .update({accept_language: acceptLanguage})
          .catch(() => {})
      }

      const maxAge = Odac.Config.auth?.maxAge || 30 * 24 * 60 * 60 * 1000
      const updateAge = Odac.Config.auth?.updateAge || 24 * 60 * 60 * 1000
      const rotationAge = Odac.Config.auth?.rotationAge || 15 * 60 * 1000 // Default 15 mins for rotation
      const rotationGrace = Odac.Config.auth?.rotationGrace || TOKEN_ROTATION_GRACE_PERIOD_MS
      const shouldRotate = Odac.Config.auth?.rotation !== false // Allow disabling rotation
      const now = Date.now()

      const lastActive = toMillis(sql_token[0].active)
      const tokenDate = toMillis(sql_token[0].date)
      const inactiveAge = now - lastActive
      const tokenAge = now - tokenDate

      // If date is before 1971, it's a marker for a rotated (grace period) token
      const isRotated = tokenDate < ROTATED_TOKEN_EPOCH_THRESHOLD_MS

      if (inactiveAge > maxAge) {
        // Naturally cleans up expired tokens and rotated tokens after grace period
        await Odac.DB[tokenTable].where('id', sql_token[0].id).delete()
        return false
      }

      this.#user = await Odac.DB[this.#table].where(primaryKey, sql_token[0].user).first()
      if (!this.#user) return false

      this.#token = sql_token[0]

      // Periodic sweep of expired tokens and rotated (grace-elapsed) epoch-marker
      // rows, driven by live traffic. Why: cleanup used to run only on login(),
      // but token-based sessions rarely log in again, so rotation leftovers
      // accumulated indefinitely.
      const sweepInterval = Odac.Config.auth?.sweepInterval || TOKEN_SWEEP_INTERVAL_MS
      if (now - Auth.#lastTokenSweep > sweepInterval) {
        Auth.#lastTokenSweep = now
        this.#cleanupExpiredTokens(tokenTable)
      }

      let triggerRotation = false
      let isRecoveryRotation = false

      // WebSocket connections (res === null) and responses whose headers are already out (an
      // open SSE stream) cannot deliver Set-Cookie headers. Rotating then would invalidate the
      // browser's cookies with no way to deliver replacements, causing a silent logout.
      const canDeliverCookies = !!this.#request.res && !this.#request.res.headersSent

      if (!isRotated) {
        if (shouldRotate && tokenAge > rotationAge) {
          if (canDeliverCookies) {
            triggerRotation = true
          } else {
            // WebSocket: Can't deliver rotated cookies, refresh active timestamp instead
            Odac.DB[tokenTable]
              .where('id', sql_token[0].id)
              .update(this.#activityRefresh(sql_token[0], browser, acceptLanguage))
              .catch(() => {})
          }
        } else if (inactiveAge > updateAge) {
          // Fallback active update if rotation is not triggered; also refreshes
          // the client baseline (see #activityRefresh)
          Odac.DB[tokenTable]
            .where('id', sql_token[0].id)
            .update(this.#activityRefresh(sql_token[0], browser, acceptLanguage))
            .catch(() => {})
        }
      } else {
        // Client still presenting a rotated (grace period) token.
        // This means the previous rotation response was lost (network hiccup, page navigation, etc.)
        // Give the client one more chance by re-issuing new credentials.
        const timeSinceRotation = inactiveAge - maxAge + rotationGrace
        if (timeSinceRotation > 5000 && canDeliverCookies) {
          triggerRotation = true
          isRecoveryRotation = true
        }
      }

      if (triggerRotation) {
        // --- Token Rotation ---
        const newTokenX = nodeCrypto.randomBytes(32).toString('hex')
        const newTokenY = nodeCrypto.randomBytes(32).toString('hex')
        const newToken = {
          id: Odac.DB.nanoid(),
          user: sql_token[0].user,
          token_x: newTokenX,
          token_y: this.#hashToken(newTokenY),
          // Refresh the client fingerprint baseline on each rotation so that
          // legitimate gradual drift (e.g. version bumps) stays tracked and
          // doesn't accumulate into a false "version jump" later.
          browser: this.#request.header('user-agent') || sql_token[0].browser,
          accept_language: this.#request.header('accept-language') || sql_token[0].accept_language,
          ip: this.#request.ip,
          date: new Date(),
          active: new Date()
        }

        // Concurrent requests carrying the same token must not each mint a replacement: only
        // the one that claims the old row rotates, the others stay signed in on the old token
        // (now in its grace period) and leave the cookies to the winner's response.
        const claimed = await this.#claimRotation(tokenTable, sql_token[0], isRecoveryRotation, now, maxAge, rotationGrace)

        if (claimed) {
          const insertOk = await Odac.DB[tokenTable].insert(newToken).catch(e => {
            console.error('Odac Auth Error: Token rotation failed', e.message)
            return false
          })

          if (insertOk === false) {
            // Hand the old token its validity back instead of letting it lapse with the grace
            // period. A consumed recovery token is gone; that session ends as it would have.
            if (!isRecoveryRotation) {
              Odac.DB[tokenTable]
                .where('id', sql_token[0].id)
                .update({date: sql_token[0].date, active: sql_token[0].active})
                .catch(() => {})
            }
          } else {
            this.#request.cookie('odac_x', newTokenX, {
              httpOnly: true,
              secure: true,
              sameSite: 'Lax',
              'max-age': Math.floor(maxAge / 1000)
            })
            this.#request.cookie('odac_y', newTokenY, {
              httpOnly: true,
              secure: true,
              sameSite: 'Lax',
              'max-age': Math.floor(maxAge / 1000)
            })
          }
        }
      }

      return true
    }
  }

  /**
   * Claims the right to rotate a token with a conditional write.
   * Why: rotation used to insert first and mark the old row afterwards, so parallel requests
   * with the same cookie each created a replacement and all but one were left orphaned. The
   * conditional update (or delete, for a one-shot recovery) succeeds for exactly one request.
   * A normal rotation keeps the old row for the grace period (TOKEN_ROTATION_GRACE_PERIOD_MS,
   * `auth.rotationGrace`) instead of deleting it, so a lost response can still recover.
   * @returns {Promise<boolean>} Whether this request won the claim.
   */
  async #claimRotation(tokenTable, token, isRecovery, now, maxAge, rotationGrace) {
    const row = Odac.DB[tokenTable].where('id', token.id)
    const affected = isRecovery
      ? await row.delete().catch(() => 0)
      : await row
          .where('date', '>=', new Date(ROTATED_TOKEN_EPOCH_THRESHOLD_MS))
          .update({active: new Date(now - maxAge + rotationGrace), date: new Date(0)})
          .catch(() => 0)
    return Number(affected) > 0
  }

  /**
   * Reports whether password logins with these credentials are currently blocked.
   * Why: lets login UIs tell a locked-out user to wait instead of reporting bad credentials.
   * @param {object} where Same shape as login().
   * @returns {Promise<boolean>}
   */
  async loginThrottled(where) {
    const throttle = this.#loginThrottleKeys(await Auth.#resolveCriteria(where))
    return !!throttle && (await this.#isThrottled(throttle))
  }

  static async #resolveCriteria(where) {
    if (!where || typeof where !== 'object') return where
    const entries = await Promise.all(Object.entries(where).map(async ([key, value]) => [key, await value]))
    return Object.fromEntries(entries)
  }

  // Failed password logins are counted per account and client IP (stops guessing one account
  // without letting others lock it out from elsewhere) and per IP across all accounts (stops
  // credential stuffing). Each counter is a fixed window that starts at the first failure.
  #loginThrottleKeys(where) {
    if (!where || typeof where !== 'object' || !Odac.Ipc) return null
    const secrets = Auth.#secretFields()
    const keys = Object.keys(where)
    if (!keys.some(key => secrets.includes(key))) return null

    const identity = keys
      .filter(key => !secrets.includes(key))
      .sort()
      .map(key => `${key}=${where[key]}`)
      .join('&')
    const account = nodeCrypto.createHash('sha256').update(identity).digest('hex')
    // IPv6 clients are counted per network prefix: one subscriber owns a whole /64 or more.
    const ip = ipScope(this.#request.ip, Odac.Config.request?.ipv6Prefix) || 'unknown'
    const config = Odac.Config.auth || {}
    return {
      account: `auth:login:account:${account}:${ip}`,
      ip: `auth:login:ip:${ip}`,
      maxAccount: config.loginMaxAttempts || LOGIN_MAX_ATTEMPTS,
      maxIp: config.loginMaxAttemptsPerIP || LOGIN_MAX_ATTEMPTS_PER_IP,
      window: Math.ceil((config.loginWindow || LOGIN_WINDOW_SECONDS * 1000) / 1000)
    }
  }

  async #isThrottled(throttle) {
    const [account, ip] = await Promise.all([Odac.Ipc.get(throttle.account), Odac.Ipc.get(throttle.ip)])
    return Number(account ?? 0) >= throttle.maxAccount || Number(ip ?? 0) >= throttle.maxIp
  }

  // An attempt is counted before its password is checked. Reading the counters first and
  // counting the failure after the check let concurrent requests all pass the limit while
  // their scrypt checks were still running. A full counter is left as it is, so refused attempts
  // never add to it; each result names the window its hit went to. A take that fails gives back
  // the one that succeeded before the error propagates, so a counter-store fault leaves no stray hit.
  async #reserveLoginAttempt(throttle) {
    const [account, ip] = await Promise.allSettled([
      Odac.Ipc.take(throttle.account, throttle.maxAccount, throttle.window),
      Odac.Ipc.take(throttle.ip, throttle.maxIp, throttle.window)
    ])
    const reserved = {account: account.value ?? {taken: false}, ip: ip.value ?? {taken: false}}
    const failure = [account, ip].find(result => result.status === 'rejected')
    if (!failure) return reserved
    await this.#releaseLoginAttempt(throttle, reserved)
    throw failure.reason
  }

  // Returns a reserved attempt that did not end as a wrong password (refused for the limit,
  // a lookup that threw, or a success), so only failures fill the window. Each hit goes back
  // only to the window it was taken from: one returned after its window ended must not cancel
  // an attempt counted in the next. A success clears the account counter outright, since that
  // client and account just proved the password.
  async #releaseLoginAttempt(throttle, reserved, {success = false} = {}) {
    const releases = []
    if (success) releases.push(Odac.Ipc.del(throttle.account))
    else if (reserved.account.taken) releases.push(Odac.Ipc.giveBack(throttle.account, reserved.account.window))
    if (reserved.ip.taken) releases.push(Odac.Ipc.giveBack(throttle.ip, reserved.ip.window))
    await Promise.all(releases).catch(() => {})
  }

  /**
   * Columns that hold password hashes.
   * Why: these must never appear in a WHERE clause or be compared by equality; a plaintext
   * comparison accepts plaintext-stored passwords and lets a leaked hash act as the password.
   * @returns {string[]}
   */
  static #secretFields() {
    const configured = Odac.Config.auth?.passwordField || 'password'
    return Array.isArray(configured) ? configured : [configured]
  }

  // A real scrypt hash of a random value, computed once, so a failed lookup costs the same
  // as a failed password check.
  static #dummyHashValue = null
  static #dummyHash() {
    Auth.#dummyHashValue ??= Odac.Var(nodeCrypto.randomBytes(16).toString('hex')).hashAsync()
    return Auth.#dummyHashValue
  }

  async #matchCredentials(user, criteria, identityKeys, secretKeys) {
    const outcome = {match: false, verified: false, legacyKeys: []}
    for (const key of identityKeys) {
      // The database may compare case- or type-insensitively; require an exact match.
      if (user[key] === null || user[key] === undefined || String(user[key]) !== String(criteria[key])) return outcome
    }
    for (const key of secretKeys) {
      const result = await this.#verifySecret(user[key], criteria[key])
      if (result.verified) outcome.verified = true
      if (!result.match) return outcome
      if (result.legacy) outcome.legacyKeys.push(key)
    }
    outcome.match = true
    return outcome
  }

  // scrypt runs on the thread pool: a synchronous hash on every login, registration and
  // magic-link check stalled the worker, and these endpoints need no authentication.
  async #verifySecret(stored, candidate) {
    if (typeof stored !== 'string' || stored === '' || candidate === null || candidate === undefined) return {match: false}
    const handler = Odac.Var(stored)
    if (handler.is('hash')) return {match: await handler.hashCheckAsync(String(candidate)), verified: true}
    // Unsalted MD5 is accepted only so existing accounts can sign in once and be migrated to scrypt.
    if (handler.is('md5')) return {match: Odac.Var(String(candidate)).md5() === stored.toLowerCase(), legacy: true}
    return {match: false}
  }

  async #upgradeLegacyHash(user, field, password) {
    const primaryKey = Odac.Config.auth.key || 'id'
    if (user[primaryKey] === undefined || user[primaryKey] === null) return
    try {
      const hash = await Odac.Var(String(password)).hashAsync()
      await Odac.DB[this.#table].where(primaryKey, user[primaryKey]).update({[field]: hash})
      user[field] = hash
    } catch (e) {
      console.error('Odac Auth Error: Failed to upgrade legacy password hash:', e.message)
    }
  }

  /**
   * Signs the user in and issues the auth cookies.
   * Why: password logins are throttled here, not in each caller, so the built-in form and
   * custom controllers share one limit. A throttled attempt returns false without touching the
   * database, exactly like wrong credentials. Every sign-in path (password, magic link,
   * registration) ends here, so `hook/auth.js` sees all of them.
   * @param {object} where Identity fields plus, for password logins, the password field(s).
   * @returns {Promise<boolean>}
   */
  async login(where) {
    return (await this.#login(where, null)).success
  }

  // Resolves to {success: true} or {success: false, reason}; reason is the loginFailed one
  // ('invalid', 'throttled', 'denied') or 'failed' when the token could not be stored.
  async #login(where, method) {
    this.#user = null
    where = await Auth.#resolveCriteria(where)
    method ??= Auth.#hasSecret(where) ? 'password' : 'direct'
    const throttle = this.#loginThrottleKeys(where)
    const reserved = throttle && (await this.#reserveLoginAttempt(throttle))
    if (reserved && !(reserved.account.taken && reserved.ip.taken)) {
      await this.#releaseLoginAttempt(throttle, reserved)
      await this.#loginFailed(where, method, 'throttled')
      return {success: false, reason: 'throttled'}
    }

    let user
    try {
      user = await this.check(where)
    } catch (e) {
      if (throttle) await this.#releaseLoginAttempt(throttle, reserved)
      throw e
    }
    if (!user) {
      await this.#loginFailed(where, method, 'invalid')
      return {success: false, reason: 'invalid'}
    }
    if (throttle) await this.#releaseLoginAttempt(throttle, reserved, {success: true})

    if (!(await this.#allowLogin(user, method))) {
      await this.#loginFailed(where, method, 'denied')
      return {success: false, reason: 'denied'}
    }

    // A session identifier chosen before sign-in (possibly planted) must not carry over.
    this.#request.regenerateSession()

    let key = Odac.Config.auth.key || 'id'
    let token = Odac.Config.auth.token || 'odac_auth'

    if (!Auth.#migrationCache.has(token)) {
      await this.#ensureTokenTableV2(token)
      Auth.#migrationCache.add(token)
    }

    this.#cleanupExpiredTokens(token)

    // Generate secure token using generic CSPRNG (Cryptographically Secure Pseudo-Random Number Generator)
    // Why: Math.random() is predictable and MD5 is a broken hashing algorithm.
    // We use 32 bytes (256 bits) of entropy which is industry standard.
    let token_y = nodeCrypto.randomBytes(32).toString('hex')

    let cookie = {
      id: Odac.DB.nanoid(),
      user: user[key],
      token_x: nodeCrypto.randomBytes(32).toString('hex'),
      token_y: this.#hashToken(token_y),
      browser: this.#request.header('user-agent'),
      accept_language: this.#request.header('accept-language'),
      ip: this.#request.ip,
      // Written explicitly: the column default stores zoneless text on SQLite while every
      // later write stores a Date, and the two do not compare (see toMillis()).
      date: new Date(),
      active: new Date()
    }

    const maxAge = Odac.Config.auth?.maxAge || 30 * 24 * 60 * 60 * 1000

    this.#request.cookie('odac_x', cookie.token_x, {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      'max-age': Math.floor(maxAge / 1000)
    })
    this.#request.cookie('odac_y', token_y, {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      'max-age': Math.floor(maxAge / 1000)
    })

    // Knex insert returns ids on some dbs, promise resolves to result
    const result = await Odac.DB[token].insert(cookie)
    if (!result) return {success: false, reason: 'failed'}

    if (Hook.has('auth', 'login')) await Hook.run('auth', 'login', this.#hookContext(), {user: Auth.#publicUser(user), method})
    return {success: true}
  }

  // --- LOGIN HOOKS (hook/auth.js) ---

  static #hasSecret(where) {
    if (!where || typeof where !== 'object') return false
    const secrets = Auth.#secretFields()
    return Object.keys(where).some(key => secrets.includes(key))
  }

  // Hooks get the row without password hashes, so logging or forwarding it cannot leak them.
  static #publicUser(user) {
    const copy = {...user}
    for (const field of Auth.#secretFields()) delete copy[field]
    return copy
  }

  #hookContext() {
    return this.#odac || global.Odac
  }

  // Messages returned to the visitor are translated into the request's language. Callers
  // branch on `code` or `field`, never on the text.
  #__(key, ...args) {
    return Lang.translator(this.#hookContext())(key, ...args)
  }

  // A veto hook fails closed: if the check that would block an account cannot run, the
  // account is not let in. That includes a hook/auth.js that failed to load, which may define
  // beforeLogin. Only an explicit `false` denies; any other return value allows.
  async #allowLogin(user, method) {
    if (Hook.failed('auth')) {
      console.error('\x1b[31m[ODAC]\x1b[0m Login denied: hook/auth.js failed to load, so beforeLogin cannot run')
      return false
    }
    if (!Hook.has('auth', 'beforeLogin')) return true
    const result = await Hook.run('auth', 'beforeLogin', this.#hookContext(), {user: Auth.#publicUser(user), method})
    return !result.error && result.value !== false
  }

  async #loginFailed(where, method, reason) {
    if (!Hook.has('auth', 'loginFailed')) return
    const secrets = Auth.#secretFields()
    const identity = {}
    if (where && typeof where === 'object') {
      for (const key of Object.keys(where)) if (!secrets.includes(key)) identity[key] = where[key]
    }
    await Hook.run('auth', 'loginFailed', this.#hookContext(), {identity, method, reason})
  }

  async #cleanupExpiredTokens(tokenTable) {
    const maxAge = Odac.Config.auth?.maxAge || 30 * 24 * 60 * 60 * 1000
    // Knex handles dates well, but better to pass JS Date object
    const cutoffDate = new Date(Date.now() - maxAge)

    Odac.DB[tokenTable]
      .where('active', '<', cutoffDate)
      .delete()
      .catch(() => {})
  }

  /**
   * Creates a user and, unless `options.autoLogin` is false, signs them in.
   * Why: one place enforces unique fields, hashes the password and picks the id strategy, so
   * custom sign-up controllers and magic-link sign-ups produce identical rows.
   * @param {object} data Column values of the new user.
   * @param {object} [options] passwordField, uniqueFields, autoLogin.
   * @returns {Promise<{success: boolean, user?: object, autoLogin?: boolean, error?: string}>}
   */
  async register(data, options = {}) {
    if (!Odac.Config.auth) {
      Odac.Config.auth = {}
    }

    this.#table = Odac.Config.auth.table || 'users'
    const primaryKey = Odac.Config.auth.key || 'id'
    const passwordField = options.passwordField || Auth.#secretFields()[0]
    const uniqueFields = options.uniqueFields || ['email']

    try {
      if (!Auth.#migrationCache.has(this.#table)) {
        await this.#ensureUserTableV2(this.#table, primaryKey, passwordField, uniqueFields, data)
        Auth.#migrationCache.add(this.#table)
      }
    } catch (e) {
      // If DB not configured or connection failed
      console.error('Odac Auth Error:', e.message)
      return {success: false, code: 'unavailable', error: this.#__('Database connection failed')}
    }

    if (!data || typeof data !== 'object') {
      return {success: false, error: this.#__('Invalid data provided')}
    }

    if (data[passwordField] && !Odac.Var(data[passwordField]).is('hash')) {
      data[passwordField] = await Odac.Var(data[passwordField]).hashAsync()
    }

    // Check unique fields
    for (const field of uniqueFields) {
      if (data[field]) {
        try {
          const existing = await Odac.DB[this.#table].where(field, data[field]).first()
          if (existing) {
            return {success: false, error: this.#__('%s already exists', field), field}
          }
        } catch (e) {
          console.error('Odac Auth Error checking unique:', e.message)
          return {success: false, error: this.#__('A database error occurred during registration.')}
        }
      }
    }

    // Auto-detect ID strategy (NanoID vs Auto-Increment)
    let shouldGenerateId = true

    // 1. Check User Config Preference
    if (Odac.Config.auth.idType === 'int' || Odac.Config.auth.idType === 'auto') shouldGenerateId = false
    else if (Odac.Config.auth.idType === 'string' || Odac.Config.auth.idType === 'nanoid') shouldGenerateId = true
    else {
      // 2. Detect from Database Schema (and Cache it)
      if (!Odac.Config.auth._viewedPkType) {
        try {
          // Determine column type of primary key
          const colInfo = await Odac.DB[this.#table].columnInfo(primaryKey)
          const type = colInfo?.type ? colInfo.type.toLowerCase() : 'string'

          // Common integer types in various SQL dialects
          if (type.includes('int') || type.includes('serial') || type.includes('number')) {
            Odac.Config.auth._viewedPkType = 'int'
          } else {
            Odac.Config.auth._viewedPkType = 'string'
          }
        } catch {
          // If table doesn't exist yet or error, default to string (NanoID) as per our new standard
          Odac.Config.auth._viewedPkType = 'string'
        }
      }

      if (Odac.Config.auth._viewedPkType === 'int') shouldGenerateId = false
    }

    try {
      if (shouldGenerateId && !data[primaryKey]) {
        data[primaryKey] = Odac.DB.nanoid()
      }

      const userId = await this.#insertUser(data, primaryKey, uniqueFields)

      if (userId === undefined || userId === null) {
        console.error('Odac Auth Error: Could not determine new user ID')
        return {success: false, error: this.#__('Failed to create user')}
      }

      const newUser = await Odac.DB[this.#table].where(primaryKey, userId).first()

      if (!newUser) {
        return {success: false, error: this.#__('User created but could not be retrieved')}
      }

      delete newUser[passwordField]

      if (options.autoLogin !== false) {
        const loginData = {}
        loginData[primaryKey] = userId
        const login = await this.#login(loginData, 'register')

        if (!login.success) {
          return {success: true, user: newUser, autoLogin: false, message: this.#__('User created but auto-login failed')}
        }
      }

      return {success: true, user: newUser}
    } catch (error) {
      // Driver messages name tables, columns and submitted values; they stay in the log.
      console.error('Odac Auth Error: Registration failed:', error.message)
      return {success: false, error: this.#__('Registration failed')}
    }
  }

  /**
   * Inserts the user row and resolves its primary key.
   * Why: with database-generated keys (auto-increment) the id is not in `data`; it has to come
   * from the insert itself, or registration fails after the row was already written.
   */
  async #insertUser(data, primaryKey, uniqueFields) {
    if (data[primaryKey] !== undefined && data[primaryKey] !== null) {
      await Odac.DB[this.#table].insert(data)
      return data[primaryKey]
    }

    let insert = Odac.DB[this.#table].insert(data)
    // MySQL has no RETURNING (Knex warns and ignores it) but resolves to [insertId] on its own.
    const client = String(insert.client?.config?.client || '')
    if (!client.startsWith('mysql') && typeof insert.returning === 'function') insert = insert.returning(primaryKey)

    const result = await insert
    const first = Array.isArray(result) ? result[0] : result
    const id = first !== null && typeof first === 'object' ? first[primaryKey] : first
    if (id !== undefined && id !== null && id !== 0) return id

    // Drivers that report nothing usable: locate the row through a unique field instead.
    const field = uniqueFields.find(name => data[name] !== undefined && data[name] !== null)
    if (!field) return undefined
    const row = await Odac.DB[this.#table].where(field, data[field]).first()
    return row?.[primaryKey]
  }

  /**
   * Public base URL that magic links point to.
   * Why: the link carries a login token. Building it from a client-supplied Host header lets an
   * attacker request a link for the victim's address that points at the attacker's domain. A
   * configured URL is always preferred; the request's own Host is used only when it arrived
   * through a trusted proxy (which only routes the app's domains) and is a plain host[:port].
   * @returns {string|null} Origin plus optional path prefix, without a trailing slash.
   */
  #magicLinkBase(options) {
    const configured = options.url || Odac.Config.auth?.magicLinkUrl || Odac.Config.url
    if (configured) {
      try {
        const url = new URL(configured)
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
        return url.origin + url.pathname.replace(/\/+$/, '')
      } catch {
        return null
      }
    }

    const host = this.#request.host
    if (!this.#request.fromTrustedProxy || typeof host !== 'string' || !SAFE_HOST.test(host)) return null
    return (this.#request.ssl ? 'https://' : 'http://') + host
  }

  async logout() {
    if (!this.#user) return false

    if (!Odac.Config.auth) Odac.Config.auth = {}
    // Must match the default used by check()/login() ('odac_auth'); a divergent
    // fallback here means a config-less logout deletes from the wrong table.
    const tokenTable = Odac.Config.auth.token || 'odac_auth'
    const primaryKey = Odac.Config.auth.key || 'id'
    const odacX = this.#request.cookie('odac_x')
    const browser = this.#request.header('user-agent')

    // Only this device signs out. Deleting every token of the user with the same User-Agent
    // also signed out other devices running the same browser build.
    if (this.#token) await Odac.DB[tokenTable].where('id', this.#token.id).delete()
    else if (typeof odacX === 'string' && odacX) await Odac.DB[tokenTable].where('token_x', odacX).delete()
    // The token this one replaced is still valid for the rotation grace period; it has no
    // link to its successor, so rotated rows of this user and browser go with it.
    if (browser) {
      await Odac.DB[tokenTable]
        .where('user', this.#user[primaryKey])
        .where('browser', browser)
        .where('date', '<', new Date(ROTATED_TOKEN_EPOCH_THRESHOLD_MS))
        .delete()
    }

    this.#request.cookie('odac_x', '', {'max-age': -1})
    this.#request.cookie('odac_y', '', {'max-age': -1})

    this.#token = null
    this.#user = null
    return true
  }

  // --- MAGIC LINK START ---

  /**
   * Mails a one-time sign-in link to `email`.
   * Why: passwordless sign-in; the link is rate limited per session, email and IP because
   * this endpoint sends mail to any address without authentication.
   * @param {string} email
   * @param {object} [options] redirect, errorRedirect, template, subject, from, and `lang`:
   *   the language of the mail (default: the request's language).
   * @returns {Promise<{success: boolean, message?: string, error?: string}>}
   */
  async magic(email, options = {}) {
    if (!Odac.Config.auth) Odac.Config.auth = {}
    this.#table = Odac.Config.auth.table || 'users'
    const magicTable = Odac.Config.auth.magicTable || 'odac_magic'

    // Ensure magic table exists
    try {
      if (!Auth.#migrationCache.has(magicTable)) {
        await this.#ensureMagicLinkTable(magicTable)
        Auth.#migrationCache.add(magicTable)
      }
    } catch (e) {
      console.error('Failed to ensure magic link table exists:', e)
      // Consider returning an error here to prevent further execution.
    }

    const sessionCooldown = Odac.Config.auth?.magicLinkSessionCooldown || 30 * 1000 // 30 seconds default

    // 1. Session cooldown: stops double clicks without a counter-store round trip.
    const lastRequestTime = this.#request.session('magic_last_request')
    if (lastRequestTime && Date.now() - lastRequestTime < sessionCooldown) {
      const remaining = Math.ceil((sessionCooldown - (Date.now() - lastRequestTime)) / 1000)
      return {success: false, error: this.#__('Please wait %s seconds before requesting another link.', remaining)}
    }
    this.#request.session('magic_last_request', Date.now())

    // Checked before the limits so a misconfigured app does not use up anyone's allowance.
    const baseUrl = this.#magicLinkBase(options)
    if (!baseUrl) {
      console.error(
        'Odac Auth Error: cannot build a trusted magic link URL for this request. Set "url" (or "auth.magicLinkUrl") in odac.json to the public address of the app.'
      )
      return {success: false, error: this.#__('Magic link login is not available.')}
    }

    // 2. Email and IP limits, reserved before the link is sent (see #reserveMagicLink).
    let throttle
    let reserved
    try {
      if (!Odac.Ipc) throw new Error('Odac.Ipc is not available')
      throttle = this.#magicLinkThrottle(email)
      reserved = await this.#reserveMagicLink(throttle)
    } catch (e) {
      // An unenforceable limit must not turn into no limit: this endpoint sends email to any
      // address without authentication.
      console.error('Odac Auth Error: Magic link rate limit check failed:', e.message)
      return {success: false, error: this.#__('Magic link login is temporarily unavailable.')}
    }
    if (!reserved.email.taken || !reserved.ip.taken) {
      await this.#releaseMagicLink(throttle, reserved)
      if (!reserved.email.taken)
        return {success: false, error: this.#__('Too many login attempts. Please wait a while before trying again.')}
      return {success: false, error: this.#__('Too many requests from this IP. Please wait a while.')}
    }

    // Cleanup: Remove expired tokens periodically
    this.#cleanupExpiredMagicLinks(magicTable)

    // The link goes out whether or not the address has an account: verifying it signs an
    // existing user in or registers a new one, and the same answer for both hides which exist.

    // 3. Generate secure token. 256 random bits need no slow hash (see #hashToken).
    const tokenRaw = nodeCrypto.randomBytes(32).toString('hex')
    const tokenHash = this.#hashToken(tokenRaw)

    // 4. Save to DB. created_at is explicit for the same reason as the auth token timestamps.
    try {
      await Odac.DB[magicTable].insert({
        email: email,
        token_hash: tokenHash,
        ip: this.#request.ip,
        browser: this.#request.header('user-agent'),
        created_at: new Date(),
        expires_at: new Date(Date.now() + 15 * 60 * 1000) // 15 mins
      })
    } catch (e) {
      await this.#releaseMagicLink(throttle, reserved)
      throw e
    }

    // 5. Send Email
    let link = `${baseUrl}/_odac/magic-verify?token=${tokenRaw}&email=${encodeURIComponent(email)}`
    if (options.redirect) link += `&redirect_url=${encodeURIComponent(options.redirect)}`
    // Where a failed link sends the visitor; checked against same-site paths when followed.
    if (options.errorRedirect) link += `&error_url=${encodeURIComponent(options.errorRedirect)}`

    try {
      // The person asking for the link reads it: the mail is in the request's language (the
      // form's, see Internal.bindLanguage) unless the caller names another one.
      let mail = Odac.Mail(options.template || 'auth/magic-link')
        .lang(options.lang ?? this.#hookContext()?.Lang?.current?.())
        .to(email)
        .subject(options.subject || (__ => __('Login to our site')))

      if (options.from) {
        if (typeof options.from === 'object') mail.from(options.from.email, options.from.name)
        else mail.from(options.from)
      }

      // send() reports failure by resolving false (or a Core response with success: false),
      // not by rejecting.
      const sent = await mail.send({
        link: link,
        magic_link: link,
        network: new URL(baseUrl).host,
        ip: this.#request.ip
      })
      if (!sent || sent.success === false) throw new Error(sent?.error || 'Mail delivery failed')
    } catch (e) {
      console.error('Magic Link Email Error:', e.message ?? e)
      // The link never reached the inbox: drop it and give its hits back to the limits.
      Odac.DB[magicTable]
        .where('token_hash', tokenHash)
        .delete()
        .catch(() => {})
      await this.#releaseMagicLink(throttle, reserved)
      return {success: false, error: this.#__('Failed to send email')}
    }

    return {success: true, message: this.#__('Magic link sent!')}
  }

  /**
   * Verifies a magic link and signs its owner in, registering a new user when needed.
   * Why: a failed link must tell the person what to do next, so every failure carries a
   * stable `code` besides the `error` text: 'invalid' (malformed, already used or unknown),
   * 'expired', 'denied' (refused by the beforeLogin hook) or 'failed' (registration or
   * sign-in could not complete).
   * @param {string} tokenRaw Token from the link.
   * @param {string} email Address from the link.
   * @returns {Promise<{success: boolean, user?: object, code?: string, error?: string}>}
   */
  async verifyMagicLink(tokenRaw, email) {
    if (!tokenRaw || !email) {
      return {success: false, code: 'invalid', error: this.#__('Invalid link')}
    }

    const magicTable = Odac.Config.auth?.magicTable || 'odac_magic'
    this.#table = Odac.Config.auth?.table || 'users'
    const primaryKey = Odac.Config.auth?.key || 'id'

    // 1. Find the tokens of this email, expired ones included, so an expired link can be told
    // apart from a wrong one. The magic-link rate limit keeps this a handful of rows.
    const records = (await Odac.DB[magicTable].where('email', email)) || []

    // 2. Find the matching token (verify hash)
    let validRecord = null
    // Iterate through all records without an early exit to mitigate timing attacks.
    for (const record of records) {
      if (await this.#verifyToken(record.token_hash, tokenRaw)) {
        validRecord = record
      }
    }

    if (!validRecord) {
      await this.#loginFailed({email}, 'magic', 'invalid')
      return {
        success: false,
        code: 'invalid',
        error: records.length === 0 ? this.#__('Link expired or invalid') : this.#__('Invalid token')
      }
    }

    if (!(toMillis(validRecord.expires_at) > Date.now())) {
      await this.#loginFailed({email}, 'magic', 'expired')
      return {success: false, code: 'expired', error: this.#__('Link expired or invalid')}
    }

    // 3. Consume all tokens for this email to prevent reuse of other valid links.
    await Odac.DB[magicTable].where('email', email).delete()

    // 4. Log in user (or Register if new)
    let user = await Odac.DB[this.#table].where('email', email).first()

    if (!user) {
      // Auto-Register the user

      const registerData = {
        email: email
      }

      // A random high-entropy password fills a required password column; a passwordless
      // schema has no such column. Asking the schema replaces matching driver error texts,
      // which register() no longer returns.
      if (await this.#needsGeneratedPassword()) {
        registerData[Auth.#secretFields()[0]] = nodeCrypto.randomBytes(32).toString('hex')
      }

      // Signed in below, once, so the hooks see a single 'magic' attempt.
      const regResult = await this.register(registerData, {autoLogin: false})

      if (!regResult.success) {
        return {success: false, code: 'failed', error: this.#__('Registration failed')}
      }

      user = regResult.user
    }

    const login = await this.#login({[primaryKey]: user[primaryKey]}, 'magic')
    if (!login.success) return {success: false, code: login.reason === 'denied' ? 'denied' : 'failed', error: this.#__('Login failed')}

    return {success: true, user: user}
  }

  /**
   * The magic-link failure that sent the visitor to this page, read once.
   * Why: a failed link redirects to the page it was requested from (or a configured page)
   * instead of a bare error screen; this lets that page explain what went wrong. The value is
   * kept for the rest of the request, so several forms on one page all see it.
   * @returns {{code: string, message: string}|null}
   */
  magicError() {
    if (this.#magicError !== undefined) return this.#magicError
    // Written by the /_odac/magic-verify route (Internal.magicVerify) before it redirects.
    const flash = this.#request.session('_odac_magic_error')
    if (flash) this.#request.session('_odac_magic_error', null)
    this.#magicError = flash && typeof flash.code === 'string' ? {code: flash.code, message: String(flash.message ?? '')} : null
    if (!this.#magicError) return null
    // The message is stored untranslated (one of Internal's MAGIC_LINK_ERRORS keys) and
    // translated on every call, in the page's language at that moment.
    return {code: this.#magicError.code, message: Lang.translator(this.#hookContext())(this.#magicError.message)}
  }

  async #needsGeneratedPassword() {
    if (Odac.Config.auth?.passwordless === true) return false
    try {
      return await Odac.DB.schema.hasColumn(this.#table, Auth.#secretFields()[0])
    } catch {
      // Table not created yet: register() creates it with a password column.
      return true
    }
  }

  async #ensureMagicLinkTable(tableName) {
    await Odac.DB[tableName].schema(t => {
      t.increments('id')
      t.string('email').notNullable().index()
      t.string('token_hash').notNullable()
      t.string('ip')
      t.string('browser')
      t.timestamp('created_at').defaultTo(Odac.DB.fn.now())
      t.timestamp('expires_at')
    })
  }

  // Magic-link limits live in Odac.Ipc, not in the link table: rows leave that table when a
  // link is used or expires, so a client that opened its own links never filled the limit and
  // the 1-hour window held only 15 minutes. The email key is a digest of the trimmed,
  // lower-cased address, so case variants of one mailbox share a limit and the counter store
  // holds no addresses.
  #magicLinkThrottle(email) {
    const config = Odac.Config.auth || {}
    const address = String(email ?? '')
      .trim()
      .toLowerCase()
    const digest = nodeCrypto.createHash('sha256').update(address).digest('hex')
    // IPv6 clients are counted per network prefix: one subscriber owns a whole /64 or more.
    const ip = ipScope(this.#request.ip, Odac.Config.request?.ipv6Prefix) || 'unknown'
    return {
      email: `auth:magic:email:${digest}`,
      ip: `auth:magic:ip:${ip}`,
      maxEmail: config.magicLinkMaxAttempts || 2,
      maxIp: config.magicLinkMaxAttemptsPerIP || 5,
      window: Math.ceil((config.magicLinkRateLimit || 60 * 60 * 1000) / 1000)
    }
  }

  // Both hits are taken before the link is sent: checking first and counting after let
  // concurrent requests all pass the limit. A take that fails gives back the one that succeeded
  // before the error propagates, so a counter-store fault leaves no stray hit.
  async #reserveMagicLink(throttle) {
    const [email, ip] = await Promise.allSettled([
      Odac.Ipc.take(throttle.email, throttle.maxEmail, throttle.window),
      Odac.Ipc.take(throttle.ip, throttle.maxIp, throttle.window)
    ])
    const reserved = {email: email.value ?? {taken: false}, ip: ip.value ?? {taken: false}}
    const failure = [email, ip].find(result => result.status === 'rejected')
    if (!failure) return reserved
    await this.#releaseMagicLink(throttle, reserved)
    throw failure.reason
  }

  // Returns reserved hits whose link was never sent (refused by the other limit, or a failed
  // insert or delivery), each only to the window it was taken from.
  async #releaseMagicLink(throttle, reserved) {
    const releases = []
    if (reserved.email.taken) releases.push(Odac.Ipc.giveBack(throttle.email, reserved.email.window))
    if (reserved.ip.taken) releases.push(Odac.Ipc.giveBack(throttle.ip, reserved.ip.window))
    await Promise.all(releases).catch(() => {})
  }

  #cleanupExpiredMagicLinks(tableName) {
    // Run cleanup asynchronously without awaiting (fire and forget)
    Odac.DB[tableName]
      .where('expires_at', '<', new Date())
      .delete()
      .catch(() => {}) // Silently ignore cleanup errors
  }

  // --- MAGIC LINK END ---

  // --- MIGRATION HELPERS (Code-First) ---

  async #ensureTokenTableV2(tableName) {
    const exists = await Odac.DB.schema.hasTable(tableName)

    if (!exists) {
      await Odac.DB.schema.createTable(tableName, t => {
        t.string('id', 21).primary()
        t.string('user', 21).notNullable()
        t.string('token_x').notNullable().index() // hot-path lookup key
        t.string('token_y').notNullable()
        t.string('browser').notNullable()
        t.string('accept_language')
        t.string('ip').notNullable()
        t.timestamp('date').defaultTo(Odac.DB.fn.now())
        t.timestamp('active').defaultTo(Odac.DB.fn.now()).index() // sweep range scans
      })
      return
    }

    // Migrate existing token tables. .schema()/createTable are no-ops once the
    // table exists, so column and index additions must be applied explicitly.
    try {
      if (!(await Odac.DB.schema.hasColumn(tableName, 'accept_language'))) {
        await Odac.DB.schema.alterTable(tableName, t => {
          t.string('accept_language')
        })
      }
    } catch (e) {
      console.error('Odac Auth Error: Failed to add accept_language column:', e.message)
    }

    // Ensure token_x is indexed for the per-request lookup. Adding a duplicate
    // index throws on most drivers, so a failure here means it already exists.
    try {
      await Odac.DB.schema.alterTable(tableName, t => {
        t.index('token_x')
      })
    } catch {
      /* index already present */
    }

    // Ensure active is indexed for the periodic expired-token sweep, which
    // range-scans on it. Applied separately so one existing index doesn't
    // block the other from being created.
    try {
      await Odac.DB.schema.alterTable(tableName, t => {
        t.index('active')
      })
    } catch {
      /* index already present */
    }
  }

  async #ensureUserTableV2(tableName, primaryKey, passwordField, uniqueFields, sampleData) {
    await Odac.DB[tableName].schema(t => {
      t.string(primaryKey, 21).primary()

      for (const field of uniqueFields) {
        if (field !== primaryKey) t.string(field).notNullable().unique()
      }

      if (!uniqueFields.includes(passwordField) && passwordField !== primaryKey) {
        t.string(passwordField).notNullable()
      }

      // Heuristic type guessing from sampleData
      for (const key in sampleData) {
        if (key === primaryKey || uniqueFields.includes(key) || key === passwordField) continue

        const val = sampleData[key]
        if (typeof val === 'number') {
          if (Number.isInteger(val)) t.integer(key)
          else t.float(key)
        } else if (typeof val === 'boolean') {
          t.boolean(key)
        } else {
          t.string(key)
        }
      }

      t.timestamps(true, true) // created_at, updated_at
    })
  }

  // --- TOKEN HASHING ---

  // token_x/token_y are 256-bit CSPRNG values, so they are infeasible to brute-force.
  // A slow password hash (scrypt/bcrypt) is therefore unnecessary here, and its
  // per-request cost is significant at scale — a plain SHA-256 is cryptographically
  // sufficient for high-entropy secrets and ~1000x cheaper on the hot auth path.
  #hashToken(value) {
    return '$sha256$' + nodeCrypto.createHash('sha256').update(String(value)).digest('hex')
  }

  async #verifyToken(stored, provided) {
    if (typeof stored !== 'string' || !provided) return false

    if (stored.startsWith('$sha256$')) {
      const expected = Buffer.from(stored.slice(8), 'hex')
      const actual = nodeCrypto.createHash('sha256').update(String(provided)).digest()
      if (expected.length !== actual.length) return false
      return nodeCrypto.timingSafeEqual(expected, actual)
    }

    // Backward compatibility: legacy scrypt tokens. Rehashed in place to
    // SHA-256 immediately after the first successful verification (see check()).
    if (stored.startsWith('$scrypt$')) {
      return Odac.Var(stored).hashCheckAsync(provided)
    }

    return false
  }

  // --- SESSION ANOMALY DETECTION ---

  // Extracts a coarse, version-agnostic fingerprint from a User-Agent string:
  // browser family, OS family and *major* browser version only, so that routine
  // minor updates don't churn the stored baseline.
  #parseUA(ua) {
    ua = ua || ''

    // iOS variants (CriOS/FxiOS/EdgiOS) identify the same browser families.
    const browser = /Edg(iOS)?\//.test(ua)
      ? 'Edge'
      : /OPR\/|Opera/.test(ua)
        ? 'Opera'
        : /(Firefox|FxiOS)\//.test(ua)
          ? 'Firefox'
          : /(Chrome|CriOS)\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : 'Other'

    const os = /Windows/.test(ua)
      ? 'Windows'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Android/.test(ua)
          ? 'Android'
          : /iPhone|iPad|iPod/.test(ua)
            ? 'iOS'
            : /Linux|X11/.test(ua)
              ? 'Linux'
              : 'Other'

    const pattern =
      browser === 'Edge'
        ? /Edg(?:iOS)?\/(\d+)/
        : browser === 'Opera'
          ? /OPR\/(\d+)/
          : browser === 'Firefox'
            ? /(?:Firefox|FxiOS)\/(\d+)/
            : browser === 'Chrome'
              ? /(?:Chrome|CriOS)\/(\d+)/
              : browser === 'Safari'
                ? /Version\/(\d+)/
                : null

    const match = pattern ? ua.match(pattern) : null
    const version = match ? parseInt(match[1], 10) || 0 : 0

    return {browser, os, version}
  }

  // Returns a short reason string when the presented request is anomalous enough
  // to invalidate the token, or null when it should be accepted.
  #detectAnomaly(token, currentUA, currentIP, currentLang) {
    const storedUA = token.browser || ''
    const prev = this.#parseUA(storedUA)
    const cur = this.#parseUA(currentUA)

    // Under the same cookie jar the OS and browser family cannot legitimately change.
    if (prev.os !== cur.os) return 'os_change'
    if (prev.browser !== cur.browser) return 'browser_change'

    // A browser version downgrade, or an implausibly large jump for the elapsed
    // idle time (a long absence justifies proportionally larger jumps).
    if (cur.version < prev.version) return 'version_downgrade'

    const lastActive = toMillis(token.active)
    const monthsInactive = Number.isFinite(lastActive) ? Math.max(0, (Date.now() - lastActive) / 2592000000) : 0
    const allowedJump = 3 + monthsInactive * 2
    if (cur.version - prev.version > allowedJump) return 'version_jump'

    // IP-change-gated signals: a moved network paired with any other client
    // change is treated as suspicious.
    const ipChanged = !!token.ip && !!currentIP && token.ip !== currentIP
    if (ipChanged) {
      if (storedUA !== currentUA) return 'ip_ua_mismatch'
      // Rows from before the accept_language column existed have no baseline;
      // the rule activates once it is backfilled.
      if (token.accept_language != null && (currentLang || '') !== token.accept_language) return 'ip_lang_mismatch'
    }

    return null
  }

  // Builds the payload for activity-timestamp updates, refreshing the stored
  // client baseline (UA / language) alongside it. Without this, tokens that
  // never rotate (rotation disabled, WebSocket-only clients) keep their
  // login-day fingerprint forever and legitimate gradual drift eventually
  // accumulates into a false version_jump.
  #activityRefresh(token, currentUA, currentLang) {
    const payload = {active: new Date()}
    if (currentUA && currentUA !== token.browser) payload.browser = currentUA
    if (currentLang && currentLang !== token.accept_language) payload.accept_language = currentLang
    return payload
  }

  /**
   * Retrieves the active auth token record or a specific column from it.
   * Why: To provide access to the current session's token metadata (e.g., auth ID, IP, date).
   *
   * @param {string|null} [col=null] - The column to retrieve, or null for the full token object.
   * @returns {object|string|number|boolean|false} The token object, column value, or false if no active session.
   */
  token(col = null) {
    if (!this.#token) return false
    if (col === null) return this.#token
    return this.#token[col]
  }

  /**
   * Retrieves the authenticated user or a specific column.
   * Why: To provide access to the current user's session data securely.
   *
   * @param {string|null} [col=null] - The column to retrieve, or null for the full user object.
   * @returns {object|string|number|boolean|false} The user object, column value, or false if not logged in.
   */
  user(col = null) {
    if (!this.#user) return false
    if (col === null) return this.#user
    return this.#user[col]
  }
}

module.exports = Auth
