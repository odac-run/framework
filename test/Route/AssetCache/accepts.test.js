const AssetCache = require('../../../src/Route/AssetCache')

describe('AssetCache.accepts()', () => {
  it.each(['/p/app.css', '/p/app.js', '/p/app.mjs', '/p/APP.CSS'])('accepts %s', file => {
    expect(AssetCache.accepts(file)).toBe(true)
  })

  it.each(['/p/app.js.map', '/p/logo.png', '/p/data.json', '/p/css', '/p/js/readme'])('declines %s', file => {
    expect(AssetCache.accepts(file)).toBe(false)
  })
})
