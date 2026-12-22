const {spawn} = require('child_process')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')

const FRAMEWORK = path.resolve(__dirname, '../..')
const BIN = path.join(FRAMEWORK, 'bin/odac.js')

// Acceptance test of the rule behind the error overlay: `odac start` never tells a visitor why
// something failed. The same app under `odac dev` must show every one of these errors, so a
// scenario that stopped failing cannot pass as "nothing leaked".

const secret = name => `secret-${name}-failure`
const PAGE = {Accept: 'text/html', 'Sec-Fetch-Dest': 'document'}
const FETCH = {Accept: '*/*', 'Sec-Fetch-Dest': 'empty'}
const CUSTOM = '<h1>custom 500</h1>'

const CONFIG = {route: {'/assets/js/odac.js': '${odac}/odac.js'}}

const FILES = {
  'package.json': '{"name": "app"}',
  'skeleton/main.html': '<!DOCTYPE html><html><head></head><body>{{ CONTENT }}</body></html>',
  'view/content/ok.html': '<p>fine</p>',
  'view/content/form.html': '<odac:form action="Shop.save"><odac:input name="title" type="text"/><odac:submit>Go</odac:submit></odac:form>',
  'view/content/bad.html': `<p>\n{{ (() => { throw new Error('${secret('view')}') })() }}</p>`,
  'class/Shop.js': `module.exports = class Shop {\n  save() { throw new Error('${secret('form')}') }\n}`,
  'controller/page/boom.js': `module.exports = () => { throw new Error('${secret('controller')}') }`,
  'controller/page/broken.js': `throw new Error('${secret('load')}')`,
  'controller/post/save.js': `module.exports = () => { throw new Error('${secret('post')}') }`
}

const routes = custom => `module.exports = Odac => {
  const page = content => Odac => { Odac.View.skeleton('main').set({content}) }
  Odac.Route.page('/ok', page('ok'))
  Odac.Route.page('/form', page('form'))
  Odac.Route.page('/bad', page('bad'))
  Odac.Route.page('/boom', 'boom')
  Odac.Route.page('/broken', 'broken')
  Odac.Route.page('/missing', 'missing')
  Odac.Route.get('/api', () => { throw new Error('${secret('api')}') }, {token: false})
  Odac.Route.post('/save', 'save', {token: false})
  Odac.Route.get('/reject', () => { Promise.reject(new Error('${secret('reject')}')); return 'sent' }, {token: false})
  ${custom ? `Odac.Route.error(500, () => '<html><head></head><body>${CUSTOM}</body></html>')` : ''}
}`

describe('odac start', () => {
  let root, child, base

  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), {recursive: true})
    fs.writeFileSync(path.join(root, rel), text)
  }

  const start = async command => {
    const port = await new Promise(resolve => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const {port} = server.address()
        server.close(() => resolve(port))
      })
    })
    // ODAC_DEV left over in the environment is not enough to open the overlay.
    const env = {...process.env, PORT: String(port), ODAC_DEV: '1'}
    for (const key of ['NODE_ENV', 'ODAC_PROXY_SOCKET', 'ODAC_APP', 'JEST_WORKER_ID']) delete env[key]
    child = spawn(process.execPath, [BIN, command], {cwd: root, env, stdio: ['pipe', 'ignore', 'ignore']})
    base = `http://127.0.0.1:${port}`
    for (let i = 0; i < 300; i++) {
      try {
        await fetch(`${base}/ok`)
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    throw new Error('The server did not start')
  }

  // The complete answer, headers included.
  const request = async (url, options) => {
    const res = await fetch(base + url, options)
    const body = await res.text()
    return {status: res.status, body, text: `${JSON.stringify([...res.headers])}\n${body}`, cookies: res.headers.getSetCookie()}
  }

  // Submits the page's <odac:form> the way client/odac.js does.
  const submitForm = async () => {
    const page = await request('/form', {headers: PAGE})
    const cookies = page.cookies.map(cookie => cookie.split(';')[0])
    const client = cookies.find(cookie => cookie.startsWith('odac_client=')).slice('odac_client='.length)
    const headers = {...FETCH, Cookie: cookies.join('; '), Referer: `${base}/form`}
    const token = await request('/', {headers: {...headers, 'X-Odac': 'token', 'X-Odac-Client': client}})
    const body = new URLSearchParams({
      _token: JSON.parse(token.body).token,
      _odac_form_token: /name="_odac_form_token" value="([^"]+)"/.exec(page.body)[1],
      title: 'x'
    })
    return request('/_odac/form', {method: 'POST', headers, body})
  }

  // Everything the dev stream says for `ms`, or until it says `wanted`.
  const listen = async (wanted, ms, act) => {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), ms)
    let text = ''
    try {
      const res = await fetch(`${base}/_odac/dev`, {signal: abort.signal})
      const acting = act()
      const decoder = new TextDecoder()
      for await (const chunk of res.body) {
        text += decoder.decode(chunk, {stream: true})
        if (wanted && text.includes(wanted)) break
      }
      await acting
    } catch {
      // Out of time.
    } finally {
      clearTimeout(timer)
      abort.abort()
    }
    return text
  }

  const post = headers => request('/save', {method: 'POST', headers, body: new URLSearchParams({title: 'x'})})

  // [what, how, status, what odac dev shows]
  const PAGES = [
    ['a controller', () => request('/boom', {headers: PAGE}), 500, secret('controller')],
    ['a view', () => request('/bad', {headers: PAGE}), 500, secret('view')],
    ['a posted page', () => post(PAGE), 500, secret('post')],
    ['a controller that does not load', () => request('/broken', {headers: PAGE}), 404, secret('load')],
    ['a missing controller', () => request('/missing', {headers: PAGE}), 404, 'Controller not found']
  ]
  const BACKGROUND = [
    ['an API', () => request('/api', {headers: FETCH}), 500, secret('api')],
    ['AJAX navigation', () => request('/bad', {headers: {...FETCH, 'X-Odac': 'ajaxload', 'X-Odac-Load': 'content'}}), 500, secret('view')],
    ['a post', () => post(FETCH), 500, secret('post')],
    ['a form action', submitForm, 200, secret('form')],
    ['a stray rejection', () => request('/reject', {headers: FETCH}), 200, secret('reject')]
  ]

  const expectClean = (what, text) => {
    const traces = [
      'secret-',
      root,
      FRAMEWORK,
      'overlay',
      'Controller not found',
      'www.js',
      'broken.js',
      'bad.html',
      'Shop.js',
      'node:internal'
    ]
    expect([what, traces.filter(trace => text.includes(trace))]).toEqual([what, []])
    expect([what, /\bat .+:\d+:\d+/.exec(text)]).toEqual([what, null])
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-start-')))
    fs.symlinkSync(path.join(FRAMEWORK, 'node_modules'), path.join(root, 'node_modules'), 'dir')
    for (const [rel, text] of Object.entries(FILES)) write(rel, text)
  })

  afterEach(async () => {
    if (child && child.exitCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve))
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 10000)
      await closed
      clearTimeout(force)
    }
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 200})
  }, 20000)

  describe.each([
    ['debug off', {}],
    ['debug: true', {debug: true}]
  ])('with %s and ODAC_DEV left over', (name, config) => {
    it.each([
      ['its own', false],
      ['a custom', true]
    ])(
      'tells visitors nothing about errors, with %s 500 page',
      async (kind, custom) => {
        write('odac.json', JSON.stringify({...CONFIG, ...config}))
        write('route/www.js', routes(custom))
        await start('start')

        const ok = await request('/ok', {headers: PAGE})
        expect(ok.status).toBe(200)
        expect(ok.body).toContain('fine')
        expectClean('a working page', ok.text)

        for (const [what, act, status] of [...PAGES, ...BACKGROUND]) {
          const answer = await act()
          expect([what, answer.status]).toEqual([what, status])
          expectClean(what, answer.text)
          if (status === 500) expect([what, answer.body.includes(CUSTOM)]).toEqual([what, custom])
        }

        for (const headers of [PAGE, FETCH]) {
          const unknown = await request('/unknown', {headers})
          expect(unknown.status).toBe(404)
          expectClean('an unknown URL', unknown.text)
          const script = await request('/_odac/dev/overlay.js', {headers})
          expect(script.status).toBe(404)
          expectClean('the overlay script', script.text)
        }

        const client = await request('/assets/js/odac.js')
        expect(client.status).toBe(200)
        expect(client.body).not.toMatch(/overlay/i)

        if (config.debug) {
          // The change stream is open in this mode. No error may travel on it.
          const stream = await listen(null, 2500, async () => {
            for (const [, act] of [...PAGES, ...BACKGROUND]) await act()
            write('controller/page/broken.js', `module.exports = ('${secret('load')}'`)
          })
          expect(stream).not.toMatch(/"(?:errors?|held)"/)
          expectClean('the change stream', stream)
        } else {
          expect((await request('/_odac/dev', {headers: FETCH})).status).toBe(404)
        }
      },
      60000
    )
  })

  it.each([
    ['its own', false],
    ['a custom', true]
  ])(
    'differs from odac dev, which shows every one of these errors, with %s 500 page',
    async (kind, custom) => {
      write('odac.json', JSON.stringify({...CONFIG, debug: true}))
      write('route/www.js', routes(custom))
      await start('dev')

      expect((await request('/ok', {headers: PAGE})).body).toContain('/_odac/dev/overlay.js')
      expect((await request('/_odac/dev/overlay.js')).status).toBe(200)

      for (const [what, act, status, shown] of PAGES) {
        const answer = await act()
        expect([what, answer.status]).toEqual([what, status])
        // The overlay's data for this page, not the errors that stand anyway.
        const data = JSON.parse(/id="odac-dev-overlay">(.*?)<\/script>/.exec(answer.body)[1])
        expect([what, data.errors.map(({message}) => message).join()]).toEqual([what, expect.stringContaining(shown)])
        if (status === 500) expect([what, answer.body.includes(CUSTOM)]).toEqual([what, custom])
      }
      for (const [what, act, status, shown] of BACKGROUND) {
        let answer
        const stream = await listen(shown, 10000, async () => (answer = await act()))
        expect([what, stream.includes(shown)]).toEqual([what, true])
        // The answer itself is the one production gives.
        expect([what, answer.status, answer.body.includes(shown)]).toEqual([what, status, false])
      }
    },
    90000
  )
})
