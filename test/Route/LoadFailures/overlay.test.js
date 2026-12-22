const {execFile} = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROUTE = path.resolve(__dirname, '../../../src/Route.js')

// Hot reload relies on require.cache, which Jest's module registry ignores, so the loader runs in
// a plain Node process under the `odac dev` gate. Each step writes files (null deletes one), runs
// one load cycle and records the standing errors and how many messages the tabs were sent.
const HARNESS = `
const fs = require('fs')
const path = require('path')
const dir = process.argv[2]
global.__dir = dir
process.env.ODAC_DEV = '1'
delete process.env.NODE_ENV
const DevReload = require(${JSON.stringify(path.resolve(__dirname, '../../../src/Route/DevReload.js'))})
let sent = 0
DevReload.prototype.start = () => {}
DevReload.prototype.broadcast = () => sent++
const Route = require(${JSON.stringify(ROUTE)})
const route = new Route()
global.Odac = {Route: route, Config: {debug: true}}
const logs = []
console.error = (...args) => logs.push(args.map(String).join(' '))
const steps = JSON.parse(fs.readFileSync(path.join(dir, 'steps.json')))
let offset = -1000
;(async () => {
  const results = []
  for (const files of steps) {
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(dir, rel)
      if (content === null) { fs.rmSync(file); continue }
      fs.mkdirSync(path.dirname(file), {recursive: true})
      fs.writeFileSync(file, content)
      const time = new Date(Date.now() + offset * 1000)
      fs.utimesSync(file, time, time)
    }
    offset += 5
    sent = 0
    const logged = logs.length
    await route.init()
    route.stopDevReload()
    const site = route.routes.www ?? {}
    results.push({
      errors: route.errorOverlay.message().errors.map(e => e.message.split('\\n')[0] + ' @ ' + e.file + (e.line ? ':' + e.line : '')),
      kinds: [...new Set(route.errorOverlay.message().errors.map(e => e.kind))],
      sent,
      logged: logs.length - logged,
      routes: Object.values(site).flatMap(urls => Object.keys(urls)),
      socket: !!route.wsServer.getRoute('/live', 'www')
    })
  }
  route.stopCron()
  process.stdout.write(JSON.stringify(results), () => process.exit(0))
})()
`

const run = steps => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-failures-')))
  fs.writeFileSync(path.join(dir, 'harness.js'), HARNESS)
  fs.writeFileSync(path.join(dir, 'steps.json'), JSON.stringify(steps))
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(dir, 'harness.js'), dir], {timeout: 20000}, (err, stdout, stderr) => {
      fs.rmSync(dir, {recursive: true, force: true})
      if (err) return reject(new Error(stderr || err.message))
      resolve(JSON.parse(stdout))
    })
  })
}

const ROUTES = "module.exports = Odac => {\n  Odac.Route.page('/a', 'a')\n}"
const BROKEN = 'const ok = 1\nmodule.exports = ('
const errors = results => results.map(result => result.errors)

describe('Load failures in the error overlay', () => {
  it.each([
    ['class', 'class/Shop.js', 'module.exports = {}'],
    ['middleware', 'middleware/guard.js', 'module.exports = () => true'],
    ['hook', 'hook/auth.js', 'module.exports = {login: () => 1}'],
    ['route file', 'route/www.js', ROUTES],
    ['controller', 'controller/page/a.js', 'module.exports = () => 1']
  ])('stands while a %s is broken, is told once, and goes when it is fixed', async (kind, file, fixed) => {
    const app = {'route/www.js': ROUTES, 'controller/page/a.js': 'module.exports = () => 1'}
    const results = await run([{...app, [file]: BROKEN}, {}, {[file]: fixed}, {[file]: BROKEN}, {}, {[file]: fixed}])
    const failure = [`Unexpected token ')' @ ${file}:2`]
    expect(errors(results).map(list => list.map(text => text.replace(/^.* @/, "Unexpected token ')' @")))).toEqual([
      failure,
      failure,
      [],
      failure,
      failure,
      []
    ])
    expect(results[0].kinds).toEqual(['load'])
    // The poll neither tells the tabs nor the terminal again.
    for (const poll of [results[1], results[4]]) expect(poll).toMatchObject({sent: 0, logged: 0})
    expect(results[5].routes).toEqual(['/a'])
  })

  it.each([
    ['class', 'class/Shop.js'],
    ['middleware', 'middleware/guard.js'],
    ['hook', 'hook/auth.js'],
    ['route file', 'route/shop.js']
  ])('goes when the broken %s is deleted', async (kind, file) => {
    const results = await run([{'route/www.js': 'module.exports = () => {}', [file]: BROKEN}, {[file]: null}])
    expect(errors(results).map(list => list.length)).toEqual([1, 0])
  })

  it('names the expected path of a missing controller at the line that declares it', async () => {
    const results = await run([{'route/www.js': ROUTES}, {}, {'controller/page/a.js': 'module.exports = () => 1'}])
    const missing = ['Controller not found: controller/page/a.js @ route/www.js:2']
    expect(errors(results)).toEqual([missing, missing, []])
    expect(results[1]).toMatchObject({sent: 0, logged: 0})
    // The route works without touching the route file.
    expect(results.map(({routes}) => routes)).toEqual([[], [], ['/a']])
  })

  it('stays quiet about several routes that miss the same controller', async () => {
    const twice = "module.exports = Odac => {\n  Odac.Route.page('/a', 'a')\n  Odac.Route.page('/b', 'a')\n}"
    const results = await run([{'route/www.js': twice}, {}])
    expect(results[0].errors).toHaveLength(2)
    expect(results[1]).toMatchObject({sent: 0, logged: 0})
  })

  it('goes when the route file no longer names the controller', async () => {
    const results = await run([
      {
        'route/www.js': "module.exports = Odac => { Odac.Route.page('/a', 'a'); Odac.Route.page('/b', 'b') }",
        'controller/page/b.js': BROKEN
      },
      {'route/www.js': 'module.exports = () => {}'}
    ])
    expect(errors(results).map(list => list.length)).toEqual([2, 0])
  })

  it('loads a route file again once the class it requires is fixed', async () => {
    const route = "require('../class/Shop.js')\nmodule.exports = Odac => Odac.Route.page('/x', () => 1)"
    const results = await run([{'route/www.js': route, 'class/Shop.js': BROKEN}, {'class/Shop.js': 'module.exports = {}'}])
    expect(results[0].errors.length).toBeGreaterThan(0)
    expect(results[1]).toMatchObject({errors: [], routes: ['/x']})
  })

  it('goes when a broken controller is put back as it was', async () => {
    const app = {'route/www.js': ROUTES, 'controller/page/a.js': 'module.exports = () => 1'}
    const results = await run([app, {'controller/page/a.js': BROKEN}, {'controller/page/a.js': 'module.exports = () => 1'}])
    expect(errors(results).map(list => list.length)).toEqual([0, 1, 0])
  })

  it('shows a missing or unusable WebSocket controller until it can be registered', async () => {
    const results = await run([
      {'route/www.js': "module.exports = Odac => {\n  Odac.Route.ws('/live', 'live')\n}"},
      {},
      {'controller/ws/live.js': 'module.exports = {}'},
      {'controller/ws/live.js': 'module.exports = () => {}'}
    ])
    expect(errors(results)).toEqual([
      ['WebSocket controller not found: controller/ws/live.js @ route/www.js:2'],
      ['WebSocket controller not found: controller/ws/live.js @ route/www.js:2'],
      ['WebSocket controller does not export a function: controller/ws/live.js @ route/www.js:2'],
      []
    ])
    expect(results[1].sent).toBe(0)
    expect(results.map(({socket}) => socket)).toEqual([false, false, false, true])
  })
})
