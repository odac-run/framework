'use strict'

const cluster = require('node:cluster')

/**
 * WriteBuffer queue flush under a claim: rows being inserted stay in their queue until one atomic
 * settle stores the outcome, so a flusher that stops at any point loses no row; the next flush
 * takes the claim over (at-least-once).
 */

let knexLib, db, WriteBuffer, Ipc, storageData

const mockStorage = () => ({
  isReady: () => true,
  getRange: ({start, end}) =>
    [...storageData.entries()].filter(([key]) => key >= start && key <= end).map(([key, value]) => ({key, value})),
  putSync: (key, value) => storageData.set(key, value),
  removeSync: key => storageData.delete(key),
  transactionSync: callback => callback()
})

const QUEUE = 'wb:q:default:events'
const CLAIM = 'wb:qc:default:events'
const types = async () => (await db('events').select('type').orderBy('id')).map(r => r.type)

beforeEach(async () => {
  jest.resetModules()
  storageData = new Map()
  knexLib = require('knex')
  db = knexLib({client: 'sqlite3', connection: {filename: ':memory:'}, useNullAsDefault: true})
  await db.schema.createTable('events', t => {
    t.increments('id')
    t.string('type').notNullable()
  })

  Object.defineProperty(cluster, 'isPrimary', {value: true, configurable: true})
  Ipc = require('../../../src/Ipc')
  global.Odac = {Config: {buffer: {flushInterval: 999999, checkpointInterval: 999999}}, Storage: mockStorage(), Ipc}
  await Ipc.init()
  WriteBuffer = require('../../../src/Database/WriteBuffer')
  await WriteBuffer.init({default: db})
  jest.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  jest.restoreAllMocks()
  await WriteBuffer.close()
  await Ipc.close()
  await db.destroy()
  delete global.Odac
})

describe('WriteBuffer - queue claim', () => {
  it('keeps rows being inserted in the queue and in a checkpoint taken meanwhile', async () => {
    await WriteBuffer.insert('default', 'events', [{type: 'a'}, {type: 'b'}])
    let release
    const insertItems = WriteBuffer._insertItems.bind(WriteBuffer)
    jest.spyOn(WriteBuffer, '_insertItems').mockImplementationOnce(async (...args) => {
      await new Promise(resolve => (release = resolve))
      return insertItems(...args)
    })

    const flushing = WriteBuffer.flush()
    await new Promise(resolve => setImmediate(resolve))
    await WriteBuffer.insert('default', 'events', {type: 'c'})
    await WriteBuffer._writeCheckpoint()
    expect(storageData.get(QUEUE)).toEqual([{type: 'a'}, {type: 'b'}, {type: 'c'}])

    release()
    await flushing
    expect(await types()).toEqual(['a', 'b'])
    expect(await Ipc.lrange(QUEUE, 0, -1)).toEqual([{type: 'c'}])
    expect(storageData.get(QUEUE)).toEqual([{type: 'c'}])
    expect(await Ipc.get(CLAIM)).toBeNull()
  })

  it('loses no row when storing the outcome fails, and inserts them on the next flush', async () => {
    WriteBuffer._config.maxDeadLetters = 0
    WriteBuffer._config.maxInsertAttempts = 1
    const rows = Array.from({length: 2500}, () => ({type: null}))
    await WriteBuffer.insert('default', 'events', [...rows, {type: 'ok'}])
    jest.spyOn(Ipc, 'lsettle').mockRejectedValueOnce(new Error('IPC request timed out: lsettle'))

    await expect(WriteBuffer.flush()).rejects.toThrow('timed out')
    expect(await Ipc.llen(QUEUE)).toBe(2501)
    expect(await WriteBuffer.deadLetters('default', 'events')).toEqual([])

    await WriteBuffer.flush()
    // At-least-once: the row inserted before the failed settle is inserted again.
    expect(await types()).toEqual(['ok', 'ok'])
    expect(await Ipc.llen(QUEUE)).toBe(0)
    expect(await WriteBuffer.deadLetters('default', 'events')).toHaveLength(2500)
  })

  it('takes over the claim of a flush that stopped and settles it once', async () => {
    await WriteBuffer.insert('default', 'events', [{type: 'a'}, {type: null}])
    await Ipc.lclaim(QUEUE, CLAIM, 'crashed-flusher')
    await WriteBuffer.insert('default', 'events', {type: 'later'})

    await WriteBuffer._flushQueues()

    expect(await types()).toEqual(['a'])
    expect(await Ipc.lrange(QUEUE, 0, -1)).toEqual([{type: 'later'}, {__odac_wb_attempts: 1, row: {type: null}}])
    await expect(Ipc.lsettle(QUEUE, CLAIM, 'crashed-flusher', {[QUEUE]: [{type: 'dup'}]})).resolves.toBe(false)
    expect(await Ipc.llen(QUEUE)).toBe(2)
  })

  it('flushes the rows queued behind an older claim in the same flush', async () => {
    await WriteBuffer.insert('default', 'events', [{type: 'a'}, {type: 'b'}])
    await Ipc.lclaim(QUEUE, CLAIM, 'crashed-flusher')
    await WriteBuffer.insert('default', 'events', [{type: 'c'}, {type: 'd'}])

    await WriteBuffer.flush()

    expect(await types()).toEqual(['a', 'b', 'c', 'd'])
    expect(await Ipc.llen(QUEUE)).toBe(0)
    expect(await Ipc.smembers('wb:idx:queues')).not.toContain('default:events')
    expect(storageData.has(QUEUE)).toBe(false)
  })

  it('makes at most one extra pass while rows keep arriving', async () => {
    await WriteBuffer.insert('default', 'events', {type: 'a'})
    await Ipc.lclaim(QUEUE, CLAIM, 'crashed-flusher')
    await WriteBuffer.insert('default', 'events', {type: 'b'})
    const insertItems = WriteBuffer._insertItems.bind(WriteBuffer)
    const inserting = jest.spyOn(WriteBuffer, '_insertItems').mockImplementation(async (...args) => {
      await Ipc.rpush(QUEUE, {type: 'new'})
      return insertItems(...args)
    })

    await WriteBuffer.flush()

    expect(inserting).toHaveBeenCalledTimes(2)
    expect(await types()).toEqual(['a', 'b', 'new'])
    expect(await Ipc.lrange(QUEUE, 0, -1)).toEqual([{type: 'new'}])
    expect(await Ipc.smembers('wb:idx:queues')).toContain('default:events')
  })

  it('stops before the extra pass when the flush lock was lost', async () => {
    await WriteBuffer.insert('default', 'events', {type: 'a'})
    await Ipc.lclaim(QUEUE, CLAIM, 'crashed-flusher')
    await WriteBuffer.insert('default', 'events', {type: 'b'})
    const guard = {lost: false}
    const insertItems = WriteBuffer._insertItems.bind(WriteBuffer)
    jest.spyOn(WriteBuffer, '_insertItems').mockImplementation(async (...args) => {
      guard.lost = true
      return insertItems(...args)
    })

    await WriteBuffer._flushQueues(undefined, undefined, guard)

    expect(await types()).toEqual(['a'])
    expect(await Ipc.lrange(QUEUE, 0, -1)).toEqual([{type: 'b'}])
  })

  it('leaves the outcome to the flush that took its claim over', async () => {
    await WriteBuffer.insert('default', 'events', {type: null})
    const insertItems = WriteBuffer._insertItems.bind(WriteBuffer)
    jest.spyOn(WriteBuffer, '_insertItems').mockImplementationOnce(async (...args) => {
      await Ipc.lclaim(QUEUE, CLAIM, 'other-flusher')
      return insertItems(...args)
    })

    await WriteBuffer._flushQueues()

    expect(await Ipc.lrange(QUEUE, 0, -1)).toEqual([{type: null}])
    expect(console.error.mock.calls.flat().join('\n')).toContain('taken over')
  })

  it('re-indexes a queue that got a row while it was being unindexed', async () => {
    await WriteBuffer.insert('default', 'events', {type: 'a'})
    const srem = Ipc.srem.bind(Ipc)
    jest.spyOn(Ipc, 'srem').mockImplementation(async (key, ...members) => {
      if (key === 'wb:idx:queues') await Ipc.rpush(QUEUE, {type: 'late'})
      return srem(key, ...members)
    })

    await WriteBuffer._flushQueues()

    expect(await Ipc.smembers('wb:idx:queues')).toContain('default:events')
    await WriteBuffer._writeCheckpoint()
    expect(storageData.get(QUEUE)).toEqual([{type: 'late'}])
  })

  it('auto-flushes under the flush lock', async () => {
    WriteBuffer._config.maxQueueSize = 1
    await Ipc.lock('wb:lock:flush', 10, 'periodic-flush')
    const lclaim = jest.spyOn(Ipc, 'lclaim')

    await WriteBuffer.insert('default', 'events', {type: 'a'})
    await new Promise(resolve => setImmediate(resolve))

    expect(lclaim).not.toHaveBeenCalled()
    expect(await Ipc.llen(QUEUE)).toBe(1)
  })
})
