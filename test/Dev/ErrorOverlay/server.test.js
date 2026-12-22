const {spawn} = require('child_process')
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')

const FRAMEWORK = path.resolve(__dirname, '../../..')
const SECRET = 'overlay-secret-message'
const PAGE = {Accept: 'text/html', 'Sec-Fetch-Dest': 'document'}

// Runs the app in a real process, as `odac dev` / `odac start` do after setting the environment.
describe('Error overlay on a running server', () => {
  let root, child, base

  const freePort = () =>
    new Promise(resolve => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const {port} = server.address()
        server.close(() => resolve(port))
      })
    })

  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), {recursive: true})
    fs.writeFileSync(path.join(root, rel), text)
  }

  const start = async env => {
    const port = await freePort()
    const inherited = {...process.env}
    for (const key of ['NODE_ENV', 'ODAC_DEV', 'ODAC_PROXY_SOCKET', 'JEST_WORKER_ID']) delete inherited[key]
    child = spawn(process.execPath, [path.join(FRAMEWORK, 'index.js'), String(port)], {
      cwd: root,
      env: {...inherited, ...env},
      stdio: 'ignore'
    })
    base = `http://127.0.0.1:${port}`
    for (let i = 0; i < 200; i++) {
      try {
        await fetch(`${base}/ok`)
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    throw new Error('The server did not start')
  }

  // Everything the dev stream sends until `done` accepts it or the time is up.
  const listen = async (done, ms = 15000) => {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), ms)
    let text = ''
    try {
      const res = await fetch(`${base}/_odac/dev`, {signal: abort.signal})
      const decoder = new TextDecoder()
      for await (const chunk of res.body) {
        text += decoder.decode(chunk, {stream: true})
        if (done(text)) break
      }
    } catch {
      // Out of time, or the server is restarting.
    } finally {
      clearTimeout(timer)
      abort.abort()
    }
    return text
  }

  // Opens the failing socket and waits for the server to close it.
  const socket = () =>
    new Promise(resolve => {
      const headers = {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGVzdC1rZXktMTIzNDU2Nw=='
      }
      const req = http.get(`${base}/live`, {headers})
      req.on('upgrade', (res, connection) => {
        connection.on('end', () => connection.end())
        connection.on('close', resolve)
        connection.resume()
      })
      req.on('error', resolve)
    })

  // The complete answer, status line and headers included.
  const get = async (url, headers) => {
    const res = await fetch(base + url, {headers})
    return {status: res.status, text: JSON.stringify([...res.headers]) + (await res.text())}
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-overlay-')))
    write('odac.json', '{"debug": true}')
    write('skeleton/main.html', '<!DOCTYPE html><html><head></head><body>{{ CONTENT }}</body></html>')
    write('view/content/ok.html', '<p>fine</p>')
    write('view/content/bad.html', `<p>\n{{ (() => { throw new Error('${SECRET}') })() }}</p>`)
    write(
      'route/www.js',
      `module.exports = Odac => {
  Odac.Route.page('/ok', Odac => { Odac.View.skeleton('main').set({content: 'ok'}) })
  Odac.Route.page('/bad', Odac => { Odac.View.skeleton('main').set({content: 'bad'}) })
  Odac.Route.page('/boom', () => { throw new Error('${SECRET}') })
  Odac.Route.get('/api', () => { throw new Error('${SECRET}') }, {token: false})
  Odac.Route.use('nope').page('/middleware', () => 1)
  Odac.Route.page('/broken/{id}', 'broken')
  Odac.Route.page('/missing', 'missing')
  Odac.Route.get('/reject', () => { Promise.reject(new Error('${SECRET}')); return 'sent' }, {token: false})
  Odac.Route.get('/crash', () => { setTimeout(() => { throw new Error('${SECRET}') }, 50); return 'sent' }, {token: false})
  Odac.Route.ws('/live', () => { throw new Error('${SECRET}') }, {token: false})
}`
    )
    write('controller/page/broken.js', `throw new Error('${SECRET}')`)
    // A site whose route file never loaded has no route table at all.
    write('route/shop.js', `throw new Error('${SECRET}')`)
  })

  afterEach(async () => {
    if (child && child.exitCode === null) {
      const closed = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGTERM')
      await closed
    }
    fs.rmSync(root, {recursive: true, force: true})
  }, 40000)

  it('shows the error of a failed page under odac dev', async () => {
    await start({ODAC_DEV: '1'})

    const boom = await get('/boom', PAGE)
    expect(boom.status).toBe(500)
    expect(boom.text).toContain(SECRET)
    expect(boom.text).toContain('"file":"route/www.js","line":4')

    const bad = await get('/bad', PAGE)
    expect(bad.status).toBe(500)
    expect(bad.text).toContain('"file":"view/content/bad.html","line":2')

    expect((await get('/middleware', PAGE)).text).toContain('nope')
    expect((await get('/ok', PAGE)).text).toContain('/_odac/dev/overlay.js')
    expect((await get('/_odac/dev/overlay.js')).status).toBe(200)

    // A background request keeps the answer it has in production.
    const api = await get('/api', {'Sec-Fetch-Dest': 'empty'})
    expect(api.status).toBe(500)
    expect(api.text).not.toContain(SECRET)
  }, 60000)

  it('shows why a page is missing and errors outside a request', async () => {
    await start({ODAC_DEV: '1'})

    const broken = await get('/broken/7', PAGE)
    expect(broken.status).toBe(404)
    expect(broken.text).toContain('"file":"controller/page/broken.js","line":1')

    const missing = await get('/missing', PAGE)
    expect(missing.status).toBe(404)
    expect(missing.text).toContain('Controller not found: controller/page/missing.js')

    const unknown = await get('/unknown', PAGE)
    expect(unknown).toMatchObject({status: 404, text: expect.not.stringContaining(SECRET)})

    // Each arrives in the greeting, or live when it was still being described at that moment.
    const shown = count => listen(text => text.split('"once"').length > count)
    await get('/reject')
    expect(await shown(1)).toContain(SECRET)
    await socket()
    expect((await shown(2)).split('"once"')).toHaveLength(3)
  }, 60000)

  it('shows the error that crashed a worker once the next one runs', async () => {
    await start({ODAC_DEV: '1'})
    await get('/crash')
    await new Promise(resolve => setTimeout(resolve, 500))
    let text = ''
    for (let i = 0; i < 100 && !text.includes('"once"'); i++) {
      text = await listen(text => text.includes('"once"'), 1000)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    expect(text.split('"once"')).toHaveLength(2)
    expect(text).toContain(SECRET)
  }, 60000)

  it('explains the 404 of a site whose only route file is broken at startup', async () => {
    write('route/www.js', `const a = 1\nmodule.exports = (`)
    await start({ODAC_DEV: '1'})
    const page = await get('/', PAGE)
    expect(page.status).toBe(404)
    expect(page.text).toContain('"file":"route/www.js","line":2')
  }, 60000)

  it.each([
    ['NODE_ENV=production, debug on and ODAC_DEV left over', {NODE_ENV: 'production', ODAC_DEV: '1'}],
    ['a plain node index.js', {}]
  ])(
    'sends nothing with %s',
    async (name, env) => {
      await start(env)
      for (const headers of [PAGE, {'Sec-Fetch-Dest': 'empty'}]) {
        for (const [url, status] of [
          ['/ok', 200],
          ['/bad', 500],
          ['/boom', 500],
          ['/api', 500],
          ['/middleware', 500],
          ['/broken/7', 404],
          ['/missing', 404],
          ['/_odac/dev/overlay.js', 404]
        ]) {
          const answer = await get(url, headers)
          expect([url, answer.status]).toEqual([url, status])
          for (const trace of [SECRET, 'broken.js', 'missing.js', root, FRAMEWORK, 'overlay', 'www.js', 'nope'])
            expect(answer.text).not.toContain(trace)
        }
      }
      // debug: true opens the change stream even here; errors must not travel on it.
      const listening = listen(() => false, 2000)
      await new Promise(resolve => setTimeout(resolve, 500))
      expect((await get('/reject')).status).toBe(200)
      await socket()
      write('controller/page/broken.js', `module.exports = ('${SECRET}'`)
      const stream = await listening
      for (const trace of [SECRET, 'broken.js', 'errors', 'held']) expect(stream).not.toContain(trace)
    },
    60000
  )
})
