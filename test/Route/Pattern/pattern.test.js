const {bySpecificity, compile, decodeParam, match} = require('../../../src/Route/Pattern.js')

// One set of route-pattern rules for HTTP and WebSocket routes: a literal prefix is plain text,
// and the most specific pattern of a segment count wins whatever the declaration order.

const segments = url => url.split('/')

describe('Route pattern', () => {
  it('reads a parameter, its literal prefix and static segments', () => {
    expect(compile('/@{org}/{project}/settings')).toEqual({
      count: 4,
      paramMap: [
        {index: 1, name: 'org', prefix: '@'},
        {index: 2, name: 'project', prefix: ''}
      ],
      staticChecks: [
        {index: 0, value: ''},
        {index: 3, value: 'settings'}
      ],
      rank: [2, 1, 0, 2]
    })
  })

  it('treats a segment with more than one parameter, or text after it, as static', () => {
    expect(compile('/{a}-{b}').paramMap).toEqual([])
    expect(compile('/{id}.json').paramMap).toEqual([])
  })

  it('treats empty braces as static text, not as a parameter without a name', () => {
    for (const path of ['/{}', '/@{}']) {
      expect(compile(path).paramMap).toEqual([])
      expect(match(compile(path), segments('/@acme'))).toBeNull()
      expect(match(compile(path), segments(path))).toEqual({})
    }
    expect(compile('/{a}').paramMap).toEqual([{index: 1, name: 'a', prefix: ''}])
  })

  it('matches a prefix as literal text, never as regular-expression syntax', () => {
    expect(match(compile('/v1.{id}'), segments('/v1.42'))).toEqual({id: '42'})
    expect(match(compile('/v1.{id}'), segments('/v1x42'))).toBeNull()
    expect(match(compile('/+{id}'), segments('/+7'))).toEqual({id: '7'})
    expect(match(compile('/({id})'), segments('/(7)'))).toBeNull()
    expect(match(compile('/({id}'), segments('/(7'))).toEqual({id: '7'})
  })

  it('never matches an empty parameter value', () => {
    expect(match(compile('/@{org}/settings'), segments('/@/settings'))).toBeNull()
    expect(match(compile('/a/{id}/b'), segments('/a//b'))).toBeNull()
  })

  it('refuses a URL with another segment count or another static segment', () => {
    expect(match(compile('/room/{id}'), segments('/room/1/x'))).toBeNull()
    expect(match(compile('/room/{id}'), segments('/hall/1'))).toBeNull()
  })

  it('decodes each value once and keeps malformed escapes', () => {
    expect(match(compile('/f/{name}'), segments('/f/a%2Fb'))).toEqual({name: 'a/b'})
    expect(decodeParam('50%')).toBe('50%')
  })

  it('orders static before prefixed before bare, from the left, keeping ties in order', () => {
    const routes = ['/{p}/{page}', '/{p}/settings', '/@{org}/settings', '/@{org}/{page}', '/{q}/settings'].map(path => ({
      path,
      ...compile(path)
    }))
    expect(routes.sort(bySpecificity).map(r => r.path)).toEqual([
      '/@{org}/settings',
      '/@{org}/{page}',
      '/{p}/settings',
      '/{q}/settings',
      '/{p}/{page}'
    ])
  })
})
