'use strict'

const cluster = require('node:cluster')

/**
 * Ipc.take() / Ipc.giveBack(): a fixed-window limit whose hits can be returned.
 * A full window is refused without being changed, and a hit goes back only to the window it was
 * taken from, so a return that lands after its window ended never cancels a hit of the next one.
 */

let Ipc

beforeEach(async () => {
  jest.resetModules()
  Object.defineProperty(cluster, 'isPrimary', {value: true, configurable: true})
  Ipc = require('../../src/Ipc')
  global.Odac = {Config: {}}
  await Ipc.init()
})

afterEach(async () => {
  jest.useRealTimers()
  await Ipc.close()
  delete global.Odac
})

describe('Ipc - take()', () => {
  it('counts hits in one window up to the limit', async () => {
    const first = await Ipc.take('limit:a', 2, 60)
    const second = await Ipc.take('limit:a', 2, 60)

    expect(first).toEqual({taken: true, count: 1, window: expect.any(String)})
    expect(second).toEqual({taken: true, count: 2, window: first.window})
    expect(await Ipc.get('limit:a')).toBe(2)
  })

  it('refuses a full window without changing it', async () => {
    await Ipc.take('limit:b', 1, 60)
    const refused = await Ipc.take('limit:b', 1, 60)

    expect(refused.taken).toBe(false)
    expect(refused.count).toBe(1)
    expect(await Ipc.get('limit:b')).toBe(1)
  })

  it('opens a new window with a new id once the old one ended, never extending it before', async () => {
    jest.useFakeTimers({now: 1_000_000, doNotFake: ['nextTick', 'setImmediate']})
    const first = await Ipc.take('limit:c', 5, 60)
    jest.setSystemTime(1_000_000 + 59_000)
    await Ipc.take('limit:c', 5, 60)
    expect(Ipc._memoryStore.get('limit:c').expireAt).toBe(1_000_000 + 60_000)

    jest.setSystemTime(1_000_000 + 61_000)
    const next = await Ipc.take('limit:c', 5, 60)
    expect(next.count).toBe(1)
    expect(next.window).not.toBe(first.window)
  })

  it('adopts a count written by incrBy into a window', async () => {
    await Ipc.incrBy('limit:d', 2)
    const hit = await Ipc.take('limit:d', 5, 60)

    expect(hit).toEqual({taken: true, count: 3, window: expect.any(String)})
    expect(Ipc._memoryStore.get('limit:d').expireAt).toBeLessThan(Infinity)
    await expect(Ipc.giveBack('limit:d', hit.window)).resolves.toBe(true)
    expect(await Ipc.get('limit:d')).toBe(2)
  })

  it('starts a window at one over a count left below zero', async () => {
    await Ipc.incrBy('limit:e', -3, 60)
    expect((await Ipc.take('limit:e', 5, 60)).count).toBe(1)
  })

  it('rejects a limit or ttl it cannot enforce', async () => {
    await expect(Ipc.take('limit:f', 0, 60)).rejects.toThrow(TypeError)
    await expect(Ipc.take('limit:f', 1.5, 60)).rejects.toThrow(TypeError)
    await expect(Ipc.take('limit:f', 3, 0)).rejects.toThrow(TypeError)
    await expect(Ipc.take('limit:f', 3, Infinity)).rejects.toThrow(TypeError)
    await expect(Ipc.take('limit:f', 3, NaN)).rejects.toThrow(TypeError)
    await expect(Ipc.take('limit:f', 3, '60')).rejects.toThrow(TypeError)
    expect(await Ipc.get('limit:f')).toBeNull()
  })
})

describe('Ipc - giveBack()', () => {
  it('returns a hit to its window and closes the window at zero', async () => {
    const one = await Ipc.take('limit:g', 5, 60)
    const two = await Ipc.take('limit:g', 5, 60)

    await expect(Ipc.giveBack('limit:g', two.window)).resolves.toBe(true)
    expect(await Ipc.get('limit:g')).toBe(1)
    await expect(Ipc.giveBack('limit:g', one.window)).resolves.toBe(true)
    expect(await Ipc.get('limit:g')).toBeNull()
  })

  it('does not take a late return from the next window', async () => {
    jest.useFakeTimers({now: 2_000_000, doNotFake: ['nextTick', 'setImmediate']})
    const old = await Ipc.take('limit:h', 5, 60)
    jest.setSystemTime(2_000_000 + 61_000)
    await Ipc.take('limit:h', 5, 60)

    await expect(Ipc.giveBack('limit:h', old.window)).resolves.toBe(false)
    expect(await Ipc.get('limit:h')).toBe(1)
  })

  it('does nothing for an ended window, a missing key or no window', async () => {
    jest.useFakeTimers({now: 3_000_000, doNotFake: ['nextTick', 'setImmediate']})
    const hit = await Ipc.take('limit:i', 5, 60)
    jest.setSystemTime(3_000_000 + 61_000)

    await expect(Ipc.giveBack('limit:i', hit.window)).resolves.toBe(false)
    await expect(Ipc.giveBack('limit:missing', hit.window)).resolves.toBe(false)
    await expect(Ipc.giveBack('limit:i', null)).resolves.toBe(false)
    expect(await Ipc.get('limit:missing')).toBeNull()
  })
})

describe('Ipc redis - take() / giveBack()', () => {
  const mockClient = {
    connect: jest.fn().mockResolvedValue(undefined),
    eval: jest.fn(),
    quit: jest.fn().mockResolvedValue(undefined)
  }

  beforeEach(async () => {
    await Ipc.close()
    jest.resetModules()
    jest.doMock('redis', () => ({createClient: jest.fn(() => mockClient)}), {virtual: true})
    mockClient.eval.mockReset()
    Ipc = require('../../src/Ipc')
    global.Odac = {Config: {ipc: {driver: 'redis'}}}
    await Ipc.init()
  })

  it('runs take as one script over the counter and its window id', async () => {
    mockClient.eval.mockResolvedValueOnce([1, 3, 'w1'])

    await expect(Ipc.take('rate', 5, 60.2)).resolves.toEqual({taken: true, count: 3, window: 'w1'})
    const [script, {keys, arguments: args}] = mockClient.eval.mock.calls[0]
    expect(keys).toEqual(['rate', 'rate:w'])
    expect(args.slice(0, 2)).toEqual(['5', '61'])
    expect(args[2]).toMatch(/^[0-9a-f-]{36}$/)
    expect(script).toContain("redis.call('INCR', KEYS[1])")
  })

  it('gives the window id at least 1 ms when the counter is in its last millisecond', async () => {
    mockClient.eval.mockResolvedValueOnce([1, 2, 'w1'])
    await Ipc.take('rate', 5, 60)
    // PTTL reads 0 then, and SET ... PX 0 is an error.
    expect(mockClient.eval.mock.calls[0][0]).toContain('elseif ms == 0 then ms = 1 end')
  })

  it('maps a refused take and a window without an id', async () => {
    mockClient.eval.mockResolvedValueOnce([0, 5, ''])
    await expect(Ipc.take('rate', 5, 60)).resolves.toEqual({taken: false, count: 5, window: null})
  })

  it('returns a hit only through the window check script', async () => {
    mockClient.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0)

    await expect(Ipc.giveBack('rate', 'w1')).resolves.toBe(true)
    await expect(Ipc.giveBack('rate', 'w0')).resolves.toBe(false)
    expect(mockClient.eval.mock.calls[0][1]).toEqual({keys: ['rate', 'rate:w'], arguments: ['w1']})
    await expect(Ipc.giveBack('rate', '')).resolves.toBe(false)
    expect(mockClient.eval).toHaveBeenCalledTimes(2)
  })
})
