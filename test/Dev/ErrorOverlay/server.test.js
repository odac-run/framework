const {spawn} = require('child_process')
const fs = require('fs')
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
}`
    )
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
          ['/_odac/dev/overlay.js', 404]
        ]) {
          const answer = await get(url, headers)
          expect([url, answer.status]).toEqual([url, status])
          for (const trace of [SECRET, root, FRAMEWORK, 'overlay', 'www.js', 'nope']) expect(answer.text).not.toContain(trace)
        }
      }
    },
    60000
  )
})
