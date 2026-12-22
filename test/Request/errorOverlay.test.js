const {PassThrough} = require('stream')
const OdacRequest = require('../../src/Request')

describe('Request.end() with the development error overlay', () => {
  let overlay, res

  const build = (method = 'GET') => {
    const req = new PassThrough()
    Object.assign(req, {method, url: '/', headers: {host: 'localhost'}, connection: {remoteAddress: '127.0.0.1'}})
    res = {writeHead: jest.fn(), end: jest.fn(), finished: false, headersSent: false, on: jest.fn()}
    return new OdacRequest('id', req, res, {setTimeout: () => 0, Route: {errorOverlay: overlay}})
  }
  const headers = () =>
    Object.fromEntries(Object.entries(res.writeHead.mock.calls[0].at(-1)).map(([key, value]) => [key.toLowerCase(), value]))

  beforeEach(() => {
    global.Odac = {Config: {request: {timeout: 5000, maxBodySize: 1e6}}, Route: {routes: {www: {}}}, Request: {}}
    overlay = {decorate: jest.fn((Request, body) => `${body}+`)}
  })

  afterEach(() => {
    delete global.Odac
  })

  it('sends the decorated page without the length and validator of the original', () => {
    const request = build()
    request.header('content-length', 4)
    request.header('ETag', '"a"')
    request.end('page')
    expect(res.end).toHaveBeenCalledWith('page+')
    expect(headers()).not.toHaveProperty('content-length')
    expect(headers()).not.toHaveProperty('etag')
    expect(headers()['content-type']).toBe('text/html; charset=utf-8')
  })

  it('keeps headers when nothing was added', () => {
    overlay.decorate = jest.fn((Request, body) => body)
    const request = build()
    request.header('Content-Length', 4)
    request.end('page')
    expect(headers()['content-length']).toBe(4)
  })

  it('does not decorate a HEAD answer', () => {
    build('HEAD').end('page')
    expect(overlay.decorate).not.toHaveBeenCalled()
  })

  it('works without an overlay, as in production', () => {
    overlay = null
    build().end('page')
    expect(res.end).toHaveBeenCalledWith('page')
  })
})
