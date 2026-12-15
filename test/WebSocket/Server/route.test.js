const {WebSocketServer} = require('../../../src/WebSocket.js')

describe('WebSocketServer Route Management', () => {
  let server

  beforeEach(() => {
    server = new WebSocketServer()
  })

  it('should register a route', () => {
    const handler = jest.fn()
    server.route('/chat', handler)
    expect(server.getRoute('/chat').handler).toBe(handler)
  })

  it('should return null for unregistered route', () => {
    expect(server.getRoute('/unknown')).toBeNull()
  })

  it('should match parameterized routes', () => {
    const handler = jest.fn()
    server.route('/room/{id}', handler)

    const result = server.getRoute('/room/123')
    expect(result).toBeDefined()
    expect(result.handler).toBe(handler)
    expect(result.params).toEqual({id: '123'})
  })

  it('should match multiple parameters', () => {
    const handler = jest.fn()
    server.route('/chat/{room}/user/{userId}', handler)

    const result = server.getRoute('/chat/general/user/42')
    expect(result.params).toEqual({room: 'general', userId: '42'})
  })

  it('percent-decodes parameter values', () => {
    server.route('/room/{id}', jest.fn())
    expect(server.getRoute('/room/caf%C3%A9%20bar').params).toEqual({id: 'café bar'})
    expect(server.getRoute('/room/50%').params).toEqual({id: '50%'})
  })

  it('picks the most specific parametric route whatever the declaration order', () => {
    const bare = jest.fn()
    const prefixed = jest.fn()
    server.route('/{project}/ws', bare)
    server.route('/@{org}/ws', prefixed)

    expect(server.getRoute('/@acme/ws')).toEqual({handler: prefixed, options: {}, params: {org: 'acme'}})
    expect(server.getRoute('/acme/ws')).toEqual({handler: bare, options: {}, params: {project: 'acme'}})
  })

  it('matches a literal prefix as text', () => {
    server.route('/v1.{id}', jest.fn())
    server.route('/({id}', jest.fn())

    expect(server.getRoute('/v1.7').params).toEqual({id: '7'})
    expect(server.getRoute('/v1x7')).toBeNull()
    expect(server.getRoute('/(7').params).toEqual({id: '7'})
  })

  it('keeps sites apart and sees routes added, removed and restored', () => {
    const a = jest.fn()
    server.route('/room/{id}', a, {}, 'api')
    expect(server.getRoute('/room/1', 'api').handler).toBe(a)
    expect(server.getRoute('/room/1')).toBeNull()

    const removed = server.unrouteSite('api')
    expect(server.getRoute('/room/1', 'api')).toBeNull()

    server.restoreRoutes(removed)
    expect(server.getRoute('/room/1', 'api').handler).toBe(a)
  })
})
