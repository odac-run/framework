const ErrorOverlay = require('../../../src/Dev/ErrorOverlay.js')

describe('ErrorOverlay errors outside a request', () => {
  let overlay, sent, version

  beforeEach(() => {
    jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate']})
    sent = []
    version = 0
    overlay = new ErrorOverlay({root: process.cwd(), send: message => sent.push(message), version: () => version})
  })

  afterEach(() => jest.useRealTimers())

  const held = () => overlay.greeting().held.map(({error}) => error.message)

  it('reaches open tabs at once and tabs that connect shortly after, under one id', async () => {
    await overlay.announce(new Error('stray'))
    expect(sent).toEqual([{error: expect.objectContaining({message: 'stray'}), once: expect.any(String)}])
    expect(overlay.greeting().held[0].once).toBe(sent[0].once)
    jest.advanceTimersByTime(10001)
    expect(held()).toEqual([])
  })

  it('is dropped by the next update', async () => {
    await overlay.announce(new Error('stray'))
    version++
    expect(held()).toEqual([])
  })

  it('accepts any thrown value', async () => {
    await overlay.announce(undefined)
    await overlay.announce(null)
    expect(sent).toHaveLength(2)
  })

  it('is bounded', async () => {
    for (let i = 0; i < 30; i++) await overlay.announce(new Error(`e${i}`))
    expect(held()).toHaveLength(10)
  })

  it('keeps a crash until a first tab connects, then only for tabs right behind it', async () => {
    overlay.crashed(await overlay.describe(new Error('crash')))
    jest.advanceTimersByTime(3600000)
    expect(held()).toEqual(['crash'])
    jest.advanceTimersByTime(5000)
    expect(held()).toEqual(['crash'])
    jest.advanceTimersByTime(5001)
    expect(held()).toEqual([])
  })
})

describe('ErrorOverlay.attach()', () => {
  const request = headers => ({req: {headers}, res: {headersSent: false}})

  it('puts a standing error on a failed page and reports whether it stands', async () => {
    const overlay = new ErrorOverlay({root: process.cwd(), send: () => {}})
    await overlay.report('a.js', new Error('broken file'))
    const page = request({'sec-fetch-dest': 'document'})
    expect(overlay.attach(page, ['a.js', 'unknown.js'])).toBe(true)
    expect(overlay.decorate(page, 'Not Found', {status: 404})).toContain('broken file')
    expect(overlay.attach(page, ['unknown.js'])).toBe(false)

    const background = request({'sec-fetch-dest': 'empty'})
    overlay.attach(background, ['a.js'])
    expect(overlay.decorate(background, 'Not Found', {status: 404})).toBe('Not Found')
  })
})
