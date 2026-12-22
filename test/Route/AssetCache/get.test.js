const fs = require('fs')
const os = require('os')
const path = require('path')
const AssetCache = require('../../../src/Route/AssetCache')

describe('AssetCache.get()', () => {
  let dir
  let open

  const write = (name, content) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, content)
    return file
  }
  const text = async (cache, file) => (await cache.get(file))?.content.toString()

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-assets-'))
    open = jest.spyOn(fs.promises, 'open')
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(dir, {recursive: true, force: true})
  })

  it('reads a file once and serves it from memory afterwards', async () => {
    const cache = new AssetCache({settleMs: 0})
    const file = write('app.css', 'body{}')
    const first = await cache.get(file)
    expect(first.meta).toEqual(expect.objectContaining({type: 'text/css; charset=utf-8', size: 6}))
    expect(await text(cache, file)).toBe('body{}')
    expect(open).toHaveBeenCalledTimes(1)
    expect(cache.bytes).toBe(6)
  })

  it('shares one read between concurrent first requests', async () => {
    const cache = new AssetCache({settleMs: 0})
    const file = write('app.js', 'run()')
    const results = await Promise.all(Array.from({length: 20}, () => text(cache, file)))
    expect(new Set(results)).toEqual(new Set(['run()']))
    expect(open).toHaveBeenCalledTimes(1)
    expect(cache.bytes).toBe(5)
  })

  it('serves the new content at once after a change', async () => {
    const cache = new AssetCache({settleMs: 0})
    const file = write('app.css', 'old')
    await cache.get(file)
    write('app.css', 'newer')
    expect(await text(cache, file)).toBe('newer')
    expect(cache.bytes).toBe(5)
  })

  it('notices a replacement that keeps the size and the mtime', async () => {
    const cache = new AssetCache({settleMs: 0})
    const file = write('app.css', 'aaa')
    const time = new Date(Date.now() - 60000)
    fs.utimesSync(file, time, time)
    await cache.get(file)
    const next = write('next.css', 'bbb')
    fs.utimesSync(next, time, time)
    fs.renameSync(next, file)
    expect(await text(cache, file)).toBe('bbb')
  })

  it('drops a deleted file', async () => {
    const cache = new AssetCache({settleMs: 0})
    const file = write('app.css', 'body{}')
    await cache.get(file)
    fs.unlinkSync(file)
    expect(await cache.get(file)).toBeNull()
    expect(cache.bytes).toBe(0)
  })

  it('evicts the least recently used file when the total is exceeded', async () => {
    const cache = new AssetCache({settleMs: 0, maxTotalBytes: 10})
    const [a, b, c] = ['a.js', 'b.js', 'c.js'].map(name => write(name, '12345'))
    await cache.get(a)
    await cache.get(b)
    await cache.get(a)
    await cache.get(c)
    expect(cache.bytes).toBe(10)
    open.mockClear()
    await cache.get(a)
    await cache.get(c)
    expect(open).not.toHaveBeenCalled()
    await cache.get(b)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('leaves a file above the size limit to the disk path without reading it', async () => {
    const cache = new AssetCache({settleMs: 0, maxFileBytes: 4})
    expect(await cache.get(write('big.js', '12345'))).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('does not cache a file that was just written', async () => {
    const cache = new AssetCache({settleMs: 60000})
    expect(await cache.get(write('app.css', 'body{}'))).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('does not cache a directory', async () => {
    const cache = new AssetCache({settleMs: 0})
    fs.mkdirSync(path.join(dir, 'lib.js'))
    expect(await cache.get(path.join(dir, 'lib.js'))).toBeNull()
  })

  it('returns only the metadata, without reading, when no body is needed', async () => {
    const cache = new AssetCache({settleMs: 0})
    const result = await cache.get(write('app.css', 'body{}'), () => false)
    expect(result.meta.size).toBe(6)
    expect(result.content).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
  })

  it('does not cache content that changed while it was read', async () => {
    const cache = new AssetCache({settleMs: 0})
    const file = write('app.css', 'aaa')
    const close = jest.fn().mockResolvedValue()
    open.mockImplementationOnce(async () => ({
      readFile: async () => Buffer.from('aab'),
      stat: async () => ({...fs.statSync(file), mtimeMs: 1}),
      close
    }))
    expect(await cache.get(file)).toBeNull()
    expect(close).toHaveBeenCalled()
    expect(cache.bytes).toBe(0)
    expect(await text(cache, file)).toBe('aaa')
  })

  it('recovers after a failed read', async () => {
    const cache = new AssetCache({settleMs: 0})
    const file = write('app.css', 'body{}')
    open.mockRejectedValueOnce(Object.assign(new Error('too many open files'), {code: 'EMFILE'}))
    expect(await cache.get(file)).toBeNull()
    expect(await text(cache, file)).toBe('body{}')
  })
})
