const {spawn} = require('child_process')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')

const BIN = path.resolve(__dirname, '../../bin/odac.js')
const NODE_MODULES = path.resolve(__dirname, '../../node_modules')
const TAILWIND = '@import "tailwindcss";\n'

// The real compilers, primary and worker of `odac dev`, seen from an open tab.
describe('odac dev', () => {
  let root, child, base, abort, last, history

  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), {recursive: true})
    fs.writeFileSync(path.join(root, rel), text)
  }
  const css = () => fs.readFileSync(path.join(root, 'public/assets/css/app.css'), 'utf8')

  const until = async (what, check, ms = 30000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try {
        if (await check()) return
      } catch {
        // Not there yet.
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`Timed out waiting for ${what}; last errors: ${JSON.stringify(last)}`)
  }

  // Follows the dev stream as a tab does, reconnecting when the worker is replaced.
  const listen = async () => {
    while (!abort.signal.aborted) {
      try {
        const res = await fetch(`${base}/_odac/dev`, {signal: abort.signal})
        const decoder = new TextDecoder()
        let text = ''
        for await (const chunk of res.body) {
          const events = (text + decoder.decode(chunk, {stream: true})).split('\n\n')
          text = events.pop()
          for (const event of events) {
            const data = /^data: (.*)$/m.exec(event)
            const errors = data && JSON.parse(data[1]).errors
            if (!errors) continue
            last = errors
            history.push(errors.map(({message}) => message))
          }
        }
      } catch {
        // The server is starting or restarting.
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  const start = async () => {
    const port = await new Promise(resolve => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const {port} = server.address()
        server.close(() => resolve(port))
      })
    })
    const env = {...process.env, PORT: String(port)}
    for (const key of ['NODE_ENV', 'ODAC_DEV', 'ODAC_PROXY_SOCKET', 'JEST_WORKER_ID']) delete env[key]
    child = spawn(process.execPath, [BIN, 'dev'], {cwd: root, env, stdio: ['pipe', 'ignore', 'ignore']})
    base = `http://127.0.0.1:${port}`
    listen()
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-dev-')))
    fs.symlinkSync(NODE_MODULES, path.join(root, 'node_modules'), 'dir')
    last = null
    history = []
    abort = new AbortController()
    write('odac.json', '{"debug": true}')
    write('view/content/home.html', '<p class="flex">home</p>')
    write(
      'route/www.js',
      `module.exports = Odac => {
  Odac.Route.page('/', () => '<html><head></head><body>home</body></html>')
  Odac.Route.page('/crash', () => { setTimeout(() => { throw new Error('crash') }); return 'x' })
}`
    )
  })

  afterEach(async () => {
    abort.abort()
    if (child && child.exitCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve))
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 10000)
      await closed
      clearTimeout(force)
    }
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 200})
  })

  it('shows CSS that is broken at startup without flicker, and closes it once it compiles', async () => {
    write('view/css/app.css', `${TAILWIND}.a {\n  @apply nope-x;\n}\n`)
    await start()
    await until('the error', () => last?.length === 1)
    expect(last[0]).toMatchObject({kind: 'css', file: 'view/css/app.css', line: 3, column: 10})
    expect(last[0].code.find(({line}) => line === 3).text).toBe('  @apply nope-x;')

    // Longer than two restarts of the watcher.
    const seen = history.length
    await new Promise(resolve => setTimeout(resolve, 3500))
    expect(history).toHaveLength(seen)

    write('view/css/app.css', `${TAILWIND}.a {\n  @apply flex;\n}\n`)
    await until('the fix', () => last.length === 0)
    expect(css()).toContain('.a')
  }, 90000)

  it('keeps a CSS error while templates are saved and clears it when the missing file appears', async () => {
    write('view/css/app.css', TAILWIND)
    await start()
    await until('the first build', () => last && css().includes('.flex'))

    write('view/css/app.css', `${TAILWIND}@import "./_part.css";\n`)
    await until('the error', () => last.length === 1)
    expect(last[0]).toMatchObject({kind: 'css', file: 'view/css/app.css', line: 2})

    write('view/content/home.html', '<p class="flex underline">home</p>')
    await until('the template build', () => css().includes('.underline'))
    await new Promise(resolve => setTimeout(resolve, 3000))
    expect(last).toHaveLength(1)
    expect(history.slice(history.findIndex(list => list.length > 0))).not.toContainEqual([])

    write('view/css/_part.css', '.part { color: red; }\n')
    await until('the fix', () => last.length === 0)
    await until('the new CSS', () => css().includes('.part'))
  }, 90000)

  it('shows script errors, also to a worker that replaced a crashed one', async () => {
    write('view/css/app.css', TAILWIND)
    write('view/js/app.js', 'console.log(1)\n')
    await start()
    const bundle = path.join(root, 'public/assets/js/app.js')
    await until('the first build', () => last && fs.existsSync(bundle))

    write('view/js/app.js', 'console.log(1)\nconst = 2\n')
    await until('the error', () => last.length === 1)
    expect(last[0]).toMatchObject({kind: 'js', file: 'view/js/app.js', line: 2, column: 7})

    last = null
    await fetch(`${base}/crash`).catch(() => {})
    await until('the new worker', () => last?.length === 1)
    expect(last[0].kind).toBe('js')

    write('view/js/app.js', 'console.log(2)\n')
    await until('the fix', () => last.length === 0)
  }, 90000)
})
