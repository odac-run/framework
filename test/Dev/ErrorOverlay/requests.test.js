const ErrorOverlay = require('../../../src/Dev/ErrorOverlay.js')

const DOCUMENT = {'sec-fetch-dest': 'document', host: 'localhost'}

describe('ErrorOverlay and requests', () => {
  let overlay, sent

  const request = (headers = DOCUMENT, res = {headersSent: false}) => ({req: {headers}, res, method: 'get', url: '/page'})
  const data = html => JSON.parse(/id="odac-dev-overlay">(.*?)<\/script>/.exec(html)[1])

  beforeEach(() => {
    sent = []
    overlay = new ErrorOverlay({root: process.cwd(), send: message => sent.push(message), version: () => 7})
  })

  it('adds the overlay first in <head>, before the scripts of the page', () => {
    const html = '<!DOCTYPE html><html><head><script src="/app.js"></script></head><body><header></header></body></html>'
    const page = overlay.decorate(request(), html, {status: 200})
    expect(page).toMatch(/^<!DOCTYPE html><html><head><script type="application\/json" id="odac-dev-overlay">/)
    expect(page.indexOf('/_odac/dev/overlay.js')).toBeLessThan(page.indexOf('/app.js'))
    expect(data(page)).toEqual({v: 7, errors: [], standing: []})
  })

  it.each([
    ['a JSON object', {a: 1}, {status: 200}],
    ['an HTML fragment', '<p>part</p>', {status: 200}],
    ['a body of another type', '<html><head></head></html>', {status: 200, type: 'text/plain'}],
    ['a plain 404', 'Not Found', {status: 404}],
    ['a buffer', Buffer.from('<head>'), {status: 200}]
  ])('leaves %s alone', (name, body, response) => {
    expect(overlay.decorate(request(), body, response)).toBe(body)
  })

  it('leaves the answer of a background request alone and sends its error to the tab it came from', async () => {
    const Request = request({'sec-fetch-dest': 'empty', host: 'localhost', referer: 'http://localhost/cart?a=1#x'})
    await overlay.capture({Request}, new Error('api failed'))

    expect(overlay.decorate(Request, null, {status: 500})).toBeNull()
    expect(sent).toHaveLength(1)
    expect(sent[0].page).toBe('/cart?a=1')
    expect(sent[0].error).toMatchObject({message: 'api failed', request: 'GET /page'})
  })

  it.each([[undefined], ['http://other.example/cart'], ['not a url']])('sends it to every tab with the referer %s', async referer => {
    await overlay.capture({Request: request({'sec-fetch-dest': 'empty', host: 'localhost', referer})}, new Error('x'))
    expect(sent[0].page).toBeNull()
  })

  it('answers a failed page load without a body with a page holding the error', async () => {
    const Request = request()
    await overlay.capture({Request}, new Error('</script><script>alert(1)</script>'))
    const page = overlay.decorate(Request, null, {status: 500})

    expect(sent).toEqual([])
    expect(page).not.toContain('alert(1)</script>')
    expect(data(page).errors[0].message).toBe('</script><script>alert(1)</script>')
  })

  it('keeps a custom error page and adds the error to it', async () => {
    const Request = request()
    await overlay.capture({Request}, new Error('x'))
    const page = overlay.decorate(Request, '<html><head></head><body>Oops</body></html>', {status: 500})
    expect(page).toContain('<body>Oops</body>')
    expect(data(page).errors).toHaveLength(1)
  })

  it('keeps the JSON a custom error handler answers with', async () => {
    const Request = request()
    await overlay.capture({Request}, new Error('x'))
    const body = {error: true}
    expect(overlay.decorate(Request, body, {status: 500})).toBe(body)
  })

  it('sends the error when the response had already started', async () => {
    await overlay.capture({Request: request(DOCUMENT, {headersSent: true})}, new Error('late'))
    expect(sent[0].error.message).toBe('late')
  })

  it('falls back to the Accept header where the browser sends no Sec-Fetch-Dest', () => {
    const html = '<html><head></head></html>'
    const accept = 'text/html,application/xhtml+xml'
    expect(overlay.decorate(request({accept}), html, {status: 200})).not.toBe(html)
    expect(overlay.decorate(request({accept, 'x-odac': 'ajaxload'}), html, {status: 200})).toBe(html)
    expect(overlay.decorate(request({accept: '*/*'}), html, {status: 200})).toBe(html)
  })

  it('answers a page load that failed before its context existed', async () => {
    const res = {headersSent: false, writeHead: jest.fn(), end: jest.fn()}
    expect(await overlay.answer({method: 'GET', url: '/', headers: DOCUMENT}, res, new Error('constructor'))).toBe(true)
    expect(res.writeHead).toHaveBeenCalledWith(500, expect.anything())
    expect(data(res.end.mock.calls[0][0]).errors[0].message).toBe('constructor')
  })

  it('serves its script at one exact address', async () => {
    const res = {writeHead: jest.fn(), end: jest.fn()}
    expect(overlay.serve({method: 'GET', url: '/_odac/dev/overlay.js?x'}, res)).toBe(false)
    expect(overlay.serve({method: 'POST', url: '/_odac/dev/overlay.js'}, res)).toBe(false)
    expect(overlay.serve({method: 'GET', url: '/_odac/dev/overlay.js'}, res)).toBe(true)
    await new Promise(resolve => (res.end = resolve))
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({'Cache-Control': expect.stringContaining('no-store')}))
  })
})
