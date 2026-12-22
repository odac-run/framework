const canShowErrors = require('../../../src/Dev/gate.js')

describe('Dev gate', () => {
  const {ODAC_DEV, NODE_ENV} = process.env

  afterEach(() => {
    for (const [key, value] of Object.entries({ODAC_DEV, NODE_ENV})) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it.each([
    ['1', undefined, true, true],
    ['1', 'development', true, true],
    // `odac start` with "debug": true in odac.json, even with a leftover ODAC_DEV.
    ['1', 'production', true, false],
    [undefined, 'production', true, false],
    // `node index.js` without NODE_ENV: debug defaults to on, but this may well be a server.
    [undefined, undefined, true, false],
    ['1', undefined, false, false],
    ['1', undefined, undefined, false],
    ['true', undefined, true, false]
  ])('ODAC_DEV=%s NODE_ENV=%s debug=%s → %s', (dev, env, debug, expected) => {
    if (dev === undefined) delete process.env.ODAC_DEV
    else process.env.ODAC_DEV = dev
    if (env === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = env
    expect(canShowErrors({debug})).toBe(expected)
  })

  it('is closed without a config', () => {
    process.env.ODAC_DEV = '1'
    delete process.env.NODE_ENV
    expect(canShowErrors(undefined)).toBe(false)
  })
})
