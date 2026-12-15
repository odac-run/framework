const cluster = require('node:cluster')
const Auth = require('../../src/Auth.js')
const Var = require('../../src/Var.js')

// Password logins are throttled in Auth.login() so the built-in form and custom controllers
// share one limit: per account + client IP, and per IP across all accounts.

describe('Auth.login() throttling', () => {
  let Ipc
  let lookups
  const stored = new Var('s3cret').hash()

  const makeAuth = (ip = '203.0.113.9') =>
    new Auth({cookie: jest.fn(), header: name => (name === 'user-agent' ? 'TestBrowser' : null), ip, regenerateSession: jest.fn()})

  const usersTable = () => {
    const query = {
      where: () => query,
      then: (resolve, reject) => {
        lookups++
        return Promise.resolve([{id: 1, email: 'a@example.com', password: stored}]).then(resolve, reject)
      }
    }
    return query
  }

  let tokenInserts
  const tokensTable = () => {
    const query = {
      delete: () => Promise.resolve(0),
      insert: row => {
        tokenInserts.push(row)
        return Promise.resolve([1])
      },
      where: () => query
    }
    return query
  }

  beforeEach(async () => {
    jest.resetModules()
    Object.defineProperty(cluster, 'isPrimary', {value: true, configurable: true})
    Ipc = require('../../src/Ipc')
    lookups = 0
    tokenInserts = []
    global.Odac = {
      Config: {auth: {table: 'users', token: 'user_tokens'}},
      DB: {
        fn: {now: () => new Date()},
        nanoid: () => 'nano',
        schema: {hasColumn: async () => true, hasTable: async () => true, alterTable: async () => {}},
        get users() {
          return usersTable()
        },
        get user_tokens() {
          return tokensTable()
        }
      },
      Ipc,
      Var: value => new Var(value)
    }
    await Ipc.init()
  })

  afterEach(async () => {
    jest.useRealTimers()
    await Ipc.close()
    delete global.Odac
  })

  const IP_KEY = 'auth:login:ip:203.0.113.9'
  const accountKey = () => [...Ipc._memoryStore.keys()].find(key => key.startsWith('auth:login:account:'))

  const fail = (auth = makeAuth(), email = 'a@example.com') => auth.login({email, password: 'wrong'})

  it('blocks the account for that IP after five failures, even with the right password', async () => {
    for (let i = 0; i < 5; i++) await expect(fail()).resolves.toBe(false)

    const before = lookups
    await expect(makeAuth().login({email: 'a@example.com', password: 's3cret'})).resolves.toBe(false)
    expect(lookups).toBe(before)
    await expect(makeAuth().loginThrottled({email: 'a@example.com', password: 'x'})).resolves.toBe(true)
  })

  it('does not lock the account out for other IPs', async () => {
    for (let i = 0; i < 5; i++) await fail()

    await expect(makeAuth('198.51.100.1').login({email: 'a@example.com', password: 's3cret'})).resolves.toBe(true)
  })

  it('blocks an IP that fails across many accounts', async () => {
    for (let i = 0; i < 50; i++) await fail(makeAuth(), `user${i}@example.com`)

    await expect(makeAuth().loginThrottled({email: 'fresh@example.com', password: 'x'})).resolves.toBe(true)
  })

  it('counts every address of one IPv6 /64 as one IP', async () => {
    global.Odac.Config.auth.loginMaxAttemptsPerIP = 3
    for (let i = 0; i < 3; i++) await fail(makeAuth(`2001:db8:1:2::${i.toString(16)}`), `user${i}@example.com`)

    await expect(makeAuth('2001:db8:1:2:dead::1').loginThrottled({email: 'fresh@example.com', password: 'x'})).resolves.toBe(true)
    await expect(makeAuth('2001:db8:1:3::1').loginThrottled({email: 'fresh@example.com', password: 'x'})).resolves.toBe(false)
  })

  it('keeps an account locked when the attacker moves inside its IPv6 /64', async () => {
    for (let i = 0; i < 5; i++) await fail(makeAuth(`2001:db8:1:2::${i + 1}`))

    await expect(makeAuth('2001:db8:1:2::ff').loginThrottled({email: 'a@example.com', password: 'x'})).resolves.toBe(true)
  })

  it('counts failures in an expiring window', async () => {
    global.Odac.Config.auth.loginWindow = 10 * 60 * 1000
    const take = jest.spyOn(Ipc, 'take')
    await fail()

    expect(take.mock.calls.map(([, , ttl]) => ttl)).toEqual([600, 600])
  })

  it('clears the account counter after a successful login', async () => {
    for (let i = 0; i < 4; i++) await fail()
    await expect(makeAuth().login({email: 'a@example.com', password: 's3cret'})).resolves.toBe(true)

    for (let i = 0; i < 4; i++) await fail()
    await expect(makeAuth().loginThrottled({email: 'a@example.com', password: 'x'})).resolves.toBe(false)
  })

  it('moves the visitor to a new session id and writes explicit token timestamps', async () => {
    const auth = makeAuth()
    const request = {cookie: jest.fn(), header: () => 'TestBrowser', ip: '203.0.113.9', regenerateSession: jest.fn()}
    await expect(new Auth(request).login({email: 'a@example.com', password: 's3cret'})).resolves.toBe(true)

    expect(request.regenerateSession).toHaveBeenCalledTimes(1)
    expect(tokenInserts[0].date).toBeInstanceOf(Date)
    expect(tokenInserts[0].active).toBeInstanceOf(Date)
    await expect(auth.login({email: 'a@example.com', password: 'wrong'})).resolves.toBe(false)
  })

  it('verifies the password without the synchronous scrypt', async () => {
    const sync = jest.spyOn(Var.prototype, 'hashCheck')
    await expect(makeAuth().login({email: 'a@example.com', password: 's3cret'})).resolves.toBe(true)
    expect(sync).not.toHaveBeenCalled()
    sync.mockRestore()
  })

  it('lets no more concurrent wrong passwords reach the password check than the limit', async () => {
    const results = await Promise.all(Array.from({length: 20}, () => fail()))

    expect(results.every(result => result === false)).toBe(true)
    expect(lookups).toBe(5)
    // Refused attempts leave no trace: only real failures are counted.
    expect(await Ipc.get(IP_KEY)).toBe(5)
  })

  it('leaves a full counter unchanged and the other one as it was when an attempt is refused', async () => {
    for (let i = 0; i < 5; i++) await fail()
    for (let i = 0; i < 3; i++) await fail()

    expect(await Ipc.get(accountKey())).toBe(5)
    expect(await Ipc.get(IP_KEY)).toBe(5)
  })

  it('does not lock an IP when attempts are refused while sign-ins are in flight', async () => {
    global.Odac.Config.auth.loginMaxAttemptsPerIP = 3
    const signIns = Array.from({length: 3}, () => makeAuth().login({email: 'a@example.com', password: 's3cret'}))
    const refused = await Promise.all(Array.from({length: 5}, (_, i) => fail(makeAuth(), `other${i}@example.com`)))

    expect(await Promise.all(signIns)).toEqual([true, true, true])
    expect(refused.every(result => result === false)).toBe(true)
    expect(await Ipc.get(IP_KEY)).toBeNull()
    await expect(makeAuth().loginThrottled({email: 'fresh@example.com', password: 'x'})).resolves.toBe(false)
  })

  it('does not count a successful login against the IP limit', async () => {
    for (let i = 0; i < 3; i++) await fail(makeAuth(), `user${i}@example.com`)
    await expect(makeAuth().login({email: 'a@example.com', password: 's3cret'})).resolves.toBe(true)

    expect(await Ipc.get(IP_KEY)).toBe(3)
    expect(Ipc._memoryStore.get(IP_KEY).expireAt).toBeGreaterThan(Date.now())
  })

  it('does not take a late give-back from the attempts of the next window', async () => {
    jest.useFakeTimers({now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']})
    let release
    Object.defineProperty(global.Odac.DB, 'users', {
      configurable: true,
      get: () => {
        // The first lookup stalls past the window and then fails; later ones answer normally.
        if (release) return usersTable()
        return {
          where() {
            return this
          },
          then: (_resolve, reject) => {
            release = () => reject(new Error('db down'))
          }
        }
      }
    })

    const stalled = fail()
    await new Promise(resolve => setImmediate(resolve))
    jest.setSystemTime(1_000_000 + 16 * 60 * 1000)
    await expect(fail()).resolves.toBe(false)
    release()

    await expect(stalled).rejects.toThrow('db down')
    expect(await Ipc.get(accountKey())).toBe(1)
    expect(await Ipc.get(IP_KEY)).toBe(1)
  })

  it('gives the attempt back when the lookup throws', async () => {
    Object.defineProperty(global.Odac.DB, 'users', {
      get: () => {
        throw new Error('db down')
      }
    })

    await expect(fail()).rejects.toThrow('db down')
    expect(Ipc._memoryStore.size).toBe(0)
  })

  it('gives back the attempt taken from one counter when taking from the other fails', async () => {
    const take = Ipc.take.bind(Ipc)
    jest.spyOn(Ipc, 'take').mockImplementation(async (key, ...rest) => {
      if (key === IP_KEY) throw new Error('IPC request timed out: take')
      return take(key, ...rest)
    })

    await expect(fail()).rejects.toThrow('timed out')
    expect(Ipc._memoryStore.size).toBe(0)
  })

  it('does not throttle logins without a password (auto-login, magic link)', async () => {
    const auth = makeAuth()
    await expect(auth.loginThrottled({id: 1})).resolves.toBe(false)
    expect(Ipc._memoryStore.size).toBe(0)
  })
})
