const {execFile} = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

// Hot reload (debug mode) re-runs Route.init()'s loader every 5 s and relies on require.cache,
// which Jest's module registry ignores. Each scenario therefore runs in a plain Node process:
// init() is called once per step (it runs the same loader) and file mtimes are moved 5 s ahead
// between steps unless a step gives its own offset.

const ROUTE = path.resolve(__dirname, '../../src/Route.js')

const HARNESS = `
const fs = require('fs')
const path = require('path')
const Route = require(${JSON.stringify(ROUTE)})
const dir = process.argv[2]
const steps = require(path.join(dir, 'steps.js'))
global.__dir = dir
const route = new Route()
global.Odac = {Route: route, Config: {debug: false}}
const errors = []
console.error = (...args) => errors.push(args.map(String).join(' '))
let offset = 0
function write(rel, content, mtimeOffset) {
  const file = path.join(dir, rel)
  fs.mkdirSync(path.dirname(file), {recursive: true})
  fs.writeFileSync(file, content)
  const time = new Date(Date.now() + (mtimeOffset ?? offset) * 1000)
  fs.utimesSync(file, time, time)
}
;(async () => {
  const results = []
  for (const step of steps) {
    for (const [rel, content, mtimeOffset] of step.files) write(rel, content, mtimeOffset)
    await route.init()
    results.push(step.check(route, global.Odac))
    offset += 5
  }
  route.stopCron()
  process.stdout.write(JSON.stringify({results, errors}))
})()
`

function run(steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-route-'))
  fs.writeFileSync(path.join(dir, 'harness.js'), HARNESS)
  fs.writeFileSync(path.join(dir, 'steps.js'), `module.exports = ${steps}`)
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(dir, 'harness.js'), dir], {timeout: 20000}, (err, stdout, stderr) => {
      fs.rmSync(dir, {recursive: true, force: true})
      if (err) return reject(new Error(stderr || err.message))
      resolve(JSON.parse(stdout))
    })
  })
}

// Runs a custom harness script in a project directory and parses what it prints.
function runScript(dir, script) {
  fs.writeFileSync(path.join(dir, 'harness.js'), script)
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(dir, 'harness.js'), dir], {timeout: 20000}, (err, stdout, stderr) => {
      fs.rmSync(dir, {recursive: true, force: true})
      if (err) return reject(new Error(stderr || err.message))
      resolve(JSON.parse(stdout))
    })
  })
}

describe('Route.init() hot reload', () => {
  it('keeps reloading after a middleware fails to load', async () => {
    const {results} = await run(`[
      {files: [['middleware/mw.js', 'module.exports = ('], ['route/www.js', "module.exports = Odac => Odac.Route.get('/a', () => 'a')"]],
       check: r => ({loading: r.loading, route: !!r.routes.www.get['/a']})},
      {files: [['middleware/mw.js', 'module.exports = () => true']],
       check: r => ({loading: r.loading, handler: typeof r.middlewares.mw?.handler})}
    ]`)
    expect(results[0]).toEqual({loading: false, route: true})
    expect(results[1]).toEqual({loading: false, handler: 'function'})
  })

  it('drops removed routes of every method, not only page/post/get', async () => {
    const {results} = await run(`[
      {files: [['route/www.js', "module.exports = Odac => { Odac.Route.set('put', '/p', () => 1); Odac.Route.set('delete', '/d', () => 1); Odac.Route.get('/g', () => 1) }"]],
       check: r => [!!r.routes.www.put['/p'], !!r.routes.www.delete['/d'], !!r.routes.www.get['/g']]},
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.get('/g', () => 1)"]],
       check: r => [!!r.routes.www.put['/p'], !!r.routes.www.delete['/d'], !!r.routes.www.get['/g']]}
    ]`)
    expect(results).toEqual([
      [true, true, true],
      [false, false, true]
    ])
  })

  it('drops removed WebSocket routes', async () => {
    const {results} = await run(`[
      {files: [['route/www.js', "module.exports = Odac => { Odac.Route.ws('/live', () => {}); Odac.Route.ws('/keep', () => {}) }"]],
       check: r => [!!r.wsServer.getRoute('/live', 'www'), !!r.wsServer.getRoute('/keep', 'www')]},
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.ws('/keep', () => {})"]],
       check: r => [!!r.wsServer.getRoute('/live', 'www'), !!r.wsServer.getRoute('/keep', 'www')]}
    ]`)
    expect(results).toEqual([
      [true, true],
      [false, true]
    ])
  })

  it('updates middlewares, token and action of an unchanged controller route', async () => {
    const {results} = await run(`[
      {files: [['controller/Thing.js', 'module.exports = {one: () => 1, two: () => 2}', -60], ['route/www.js', "module.exports = Odac => Odac.Route.get('/c', 'Thing@one')"]],
       check: r => { const o = r.routes.www.get['/c']; return {action: o.action, middlewares: o.middlewares ?? null, token: o.token} }},
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.use('auth').get('/c', 'Thing@two', {token: false})"]],
       check: r => { const o = r.routes.www.get['/c']; return {action: o.action, middlewares: o.middlewares ?? null, token: o.token} }}
    ]`)
    expect(results).toEqual([
      {action: 'one', middlewares: null, token: true},
      {action: 'two', middlewares: ['auth'], token: false}
    ])
  })

  it('reloads a controller edited without touching the route file', async () => {
    const {results} = await run(`[
      {files: [['controller/get/hello.js', "module.exports = () => 'v1'"], ['route/www.js', "module.exports = Odac => Odac.Route.get('/h', 'hello')", -60]],
       check: r => r.routes.www.get['/h'].cache()},
      {files: [['controller/get/hello.js', "module.exports = () => 'v2'"]],
       check: r => r.routes.www.get['/h'].cache()}
    ]`)
    expect(results).toEqual(['v1', 'v2'])
  })

  it('reloads a class at once and keeps the previous module when an edit fails to load', async () => {
    const {results, errors} = await run(`[
      {files: [['class/Shop.js', 'module.exports = {v: 1}'], ['class/Zed.js', 'module.exports = {v: 1}'], ['route/www.js', 'module.exports = () => {}']],
       check: (r, Odac) => [Odac.Route.class.Shop.module.v, Odac.Route.class.Zed.module.v]},
      {files: [['class/Shop.js', 'module.exports = ('], ['class/Zed.js', 'module.exports = {v: 2}'], ['route/www.js', "module.exports = Odac => Odac.Route.get('/a', () => 1)"]],
       check: (r, Odac) => [Odac.Route.class.Shop.module.v, Odac.Route.class.Zed.module.v, !!r.routes.www.get['/a']]},
      {files: [['class/Shop.js', 'module.exports = {v: 3}']],
       check: (r, Odac) => Odac.Route.class.Shop.module.v}
    ]`)
    expect(results).toEqual([[1, 1], [1, 2, true], 3])
    expect(errors.some(e => e.includes('Failed to load class') && e.includes('Shop.js'))).toBe(true)
  })

  it('reloads middleware and route files saved again within a second', async () => {
    const {results} = await run(`[
      {files: [['middleware/mw.js', 'module.exports = () => 1', 0], ['route/www.js', "module.exports = Odac => Odac.Route.get('/a', () => 1)", 0]],
       check: r => [r.middlewares.mw.handler(), !!r.routes.www.get['/a'], !!r.routes.www.get['/b']]},
      {files: [['middleware/mw.js', 'module.exports = () => 2', 0.3], ['route/www.js', "module.exports = Odac => Odac.Route.get('/b', () => 1)", 0.3]],
       check: r => [r.middlewares.mw.handler(), !!r.routes.www.get['/a'], !!r.routes.www.get['/b']]}
    ]`)
    expect(results).toEqual([
      [1, true, false],
      [2, false, true]
    ])
  })

  it('loads a class and a middleware once the dependency they failed on is added', async () => {
    const {results, errors} = await run(`[
      {files: [['class/Shop.js', "module.exports = require('../lib/price')"], ['middleware/mw.js', "module.exports = require('../lib/guard')"], ['route/www.js', 'module.exports = () => {}']],
       check: (r, Odac) => [!!Odac.Route.class.Shop, !!r.middlewares.mw]},
      {files: [],
       check: (r, Odac) => [!!Odac.Route.class.Shop, !!r.middlewares.mw]},
      {files: [['lib/price.js', 'module.exports = {v: 1}'], ['lib/guard.js', 'module.exports = () => true']],
       check: (r, Odac) => [Odac.Route.class.Shop?.module.v, typeof r.middlewares.mw?.handler]}
    ]`)
    expect(results).toEqual([
      [false, false],
      [false, false],
      [1, 'function']
    ])
    expect(errors.filter(e => e.includes('Failed to load class'))).toHaveLength(1)
    expect(errors.filter(e => e.includes('Failed to load middleware'))).toHaveLength(1)
  })

  it('replaces the previous class once the dependency an edit needs is added', async () => {
    const {results} = await run(`[
      {files: [['class/Shop.js', 'module.exports = {v: 1}'], ['route/www.js', 'module.exports = () => {}']],
       check: (r, Odac) => Odac.Route.class.Shop.module.v},
      {files: [['class/Shop.js', "module.exports = require('../lib/price')"]],
       check: (r, Odac) => Odac.Route.class.Shop.module.v},
      {files: [['lib/price.js', 'module.exports = {v: 2}']],
       check: (r, Odac) => Odac.Route.class.Shop.module.v}
    ]`)
    expect(results).toEqual([1, 1, 2])
  })

  it('logs a class failure again only when the error changes', async () => {
    const {errors} = await run(`[
      {files: [['class/Shop.js', 'module.exports = ('], ['route/www.js', 'module.exports = () => {}']], check: () => 0},
      {files: [], check: () => 0},
      {files: [['class/Shop.js', "module.exports = require('../lib/missing')"]], check: () => 0},
      {files: [], check: () => 0}
    ]`)
    expect(errors.filter(e => e.includes('Failed to load class'))).toHaveLength(2)
  })

  it('logs a class that keeps failing only once', async () => {
    const {results, errors} = await run(`[
      {files: [['class/Shop.js', 'module.exports = ('], ['route/www.js', 'module.exports = () => {}']],
       check: (r, Odac) => !!Odac.Route.class.Shop},
      {files: [],
       check: (r, Odac) => !!Odac.Route.class.Shop},
      {files: [['class/Shop.js', 'module.exports = {v: 1}']],
       check: (r, Odac) => Odac.Route.class.Shop.module.v}
    ]`)
    expect(results).toEqual([false, false, 1])
    expect(errors.filter(e => e.includes('Failed to load class'))).toHaveLength(1)
  })

  it('queues one shared cycle behind the cycle in progress', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-route-'))
    fs.mkdirSync(path.join(dir, 'route'))
    fs.writeFileSync(path.join(dir, 'route/www.js'), 'module.exports = () => {}')
    const script = `
const fsPromises = require('fs').promises
const readdir = fsPromises.readdir
let cycles = 0
fsPromises.readdir = (p, ...rest) => { if (String(p).endsWith('/route/')) cycles++; return readdir(p, ...rest) }
const Route = require(${JSON.stringify(ROUTE)})
global.__dir = process.argv[2]
const route = new Route()
global.Odac = {Route: route, Config: {debug: false}}
;(async () => {
  const order = []
  const first = route.init().then(() => order.push(['first', cycles]))
  const second = route.init().then(() => order.push(['second', cycles]))
  const third = route.init().then(() => order.push(['third', cycles]))
  await Promise.all([first, second, third])
  route.stopCron()
  process.stdout.write(JSON.stringify(order))
})()
`
    const order = await runScript(dir, script)
    expect(order).toEqual([
      ['first', 1],
      ['second', 2],
      ['third', 2]
    ])
  })

  it.each([
    [true, true],
    [false, false]
  ])('debug %s: the /_odac/dev change stream is registered: %s', async (debug, expected) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-route-'))
    fs.mkdirSync(path.join(dir, 'route'))
    fs.writeFileSync(path.join(dir, 'route/www.js'), 'module.exports = () => {}')
    const registered = await runScript(
      dir,
      `
const Route = require(${JSON.stringify(ROUTE)})
global.__dir = process.argv[2]
const route = new Route()
global.Odac = {Route: route, Config: {debug: ${debug}}}
;(async () => {
  await route.init()
  const found = !!route.routes._odac_internal?.get?.['/_odac/dev']
  route.stopDevReload()
  route.stopCron()
  process.stdout.write(JSON.stringify(found))
  process.exit(0)
})()
`
    )
    expect(registered).toBe(expected)
  })

  it('keeps the routes of a route file caught empty mid-save, and loads the finished file', async () => {
    const {results} = await run(`[
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.get('/a', () => 1)", -60]],
       check: r => [!!r.routes.www.get['/a'], !!r.routes.www.get['/b']]},
      {files: [['route/www.js', '', 0]],
       check: r => [!!r.routes.www.get['/a'], !!r.routes.www.get['/b']]},
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.get('/b', () => 1)", 1]],
       check: r => [!!r.routes.www.get['/a'], !!r.routes.www.get['/b']]}
    ]`)
    expect(results).toEqual([
      [true, false],
      [true, false],
      [false, true]
    ])
  })

  it('loads a route file that has been left empty', async () => {
    const {results} = await run(`[
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.get('/a', () => 1)", -60]],
       check: r => !!r.routes.www.get['/a']},
      {files: [['route/www.js', '', -5]],
       check: r => !!r.routes.www.get['/a']}
    ]`)
    expect(results).toEqual([true, false])
  })

  it('keeps routes a load did not register when the file changed while it loaded', async () => {
    // The second version rewrites its own mtime while it runs, as a save landing mid-load would.
    const {results} = await run(`[
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.get('/a', () => 1)", -60]],
       check: r => [!!r.routes.www.get['/a'], !!r.routes.www.get['/b']]},
      {files: [['route/www.js', "const t = new Date(Date.now() + 20000); require('fs').utimesSync(__filename, t, t); module.exports = Odac => Odac.Route.get('/b', () => 1)", -30]],
       check: r => [!!r.routes.www.get['/a'], !!r.routes.www.get['/b']]},
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.get('/b', () => 1)", 60]],
       check: r => [!!r.routes.www.get['/a'], !!r.routes.www.get['/b']]}
    ]`)
    expect(results).toEqual([
      [true, false],
      [true, true],
      [false, true]
    ])
  })

  it('loads a file saved again mid-load under the same mtime once the save is done', async () => {
    // The second version rewrites itself while it runs (a save landing mid-load) and keeps its
    // mtime, as a coarse file-system timestamp would; only the size changes. The
    // routes only the overtaken load registered (/b) must go too.
    const finished = "module.exports = Odac => Odac.Route.get('/c', () => 1) // done"
    const rewrite =
      "const fs = require('fs'); const {mtime} = fs.statSync(__filename); " +
      `fs.writeFileSync(__filename, ${JSON.stringify(finished)}); fs.utimesSync(__filename, mtime, mtime); ` +
      "module.exports = Odac => Odac.Route.get('/b', () => 1)"
    const {results} = await run(`[
      {files: [['route/www.js', "module.exports = Odac => Odac.Route.get('/a', () => 1)", -60]],
       check: r => ['/a', '/b', '/c'].map(url => !!r.routes.www.get[url])},
      {files: [['route/www.js', ${JSON.stringify(rewrite)}, -30]],
       check: r => ['/a', '/b', '/c'].map(url => !!r.routes.www.get[url])},
      {files: [],
       check: r => ['/a', '/b', '/c'].map(url => !!r.routes.www.get[url])}
    ]`)
    expect(results).toEqual([
      [true, false, false],
      [true, true, false],
      [false, false, true]
    ])
  })

  it('finishes the cycle when an atomic save removes a route file mid-cycle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-route-'))
    fs.mkdirSync(path.join(dir, 'route'))
    fs.writeFileSync(path.join(dir, 'route/a.js'), "module.exports = Odac => Odac.Route.get('/a', () => 1)")
    fs.writeFileSync(path.join(dir, 'route/b.js'), "module.exports = Odac => Odac.Route.get('/b/{id}', () => 1)")
    const script = `
const fsPromises = require('fs').promises
const stat = fsPromises.stat
let gone = true
fsPromises.stat = (p, ...rest) => {
  if (gone && String(p).endsWith('/route/a.js')) {
    gone = false
    return Promise.reject(Object.assign(new Error('ENOENT'), {code: 'ENOENT'}))
  }
  return stat(p, ...rest)
}
const Route = require(${JSON.stringify(ROUTE)})
global.__dir = process.argv[2]
const route = new Route()
global.Odac = {Route: route, Config: {debug: false}}
const errors = []
console.error = (...args) => errors.push(args.map(String).join(' '))
;(async () => {
  await route.init()
  const first = [!!route.routes.a?.get?.['/a'], !!route.routes.b?.get?.['/b/{id}'], route.loading]
  await route.init()
  const second = !!route.routes.a?.get?.['/a']
  route.stopCron()
  process.stdout.write(JSON.stringify({first, second, errors}))
})()
`
    const {first, second, errors} = await runScript(dir, script)
    expect(first).toEqual([false, true, false])
    expect(second).toBe(true)
    expect(errors).toEqual([])
  })

  it('keeps the cron jobs of a route file that fails to reload', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-route-'))
    fs.mkdirSync(path.join(dir, 'route'))
    const file = path.join(dir, 'route/www.js')
    fs.writeFileSync(file, 'module.exports = Odac => Odac.Route.cron(() => {})')
    const old = new Date(Date.now() - 60000)
    fs.utimesSync(file, old, old)
    // The broken save registers two jobs before it throws: neither may survive, and the one
    // job of the working version must come back.
    const script = `
const fs = require('fs')
const Cron = require(${JSON.stringify(path.resolve(__dirname, '../../src/Route/Cron.js'))})
const Route = require(${JSON.stringify(ROUTE)})
global.__dir = process.argv[2]
const route = new Route()
global.Odac = {Route: route, Config: {debug: false}}
console.error = () => {}
;(async () => {
  await route.init()
  fs.writeFileSync(${JSON.stringify(file)}, "module.exports = Odac => { Odac.Route.cron(() => {}); Odac.Route.cron(() => {}); throw new Error('half saved') }")
  await route.init()
  const jobs = Cron.clear('www').length
  route.stopCron()
  process.stdout.write(JSON.stringify(jobs))
})()
`
    expect(await runScript(dir, script)).toBe(1)
  })

  it('keeps the previous routes when a route file throws', async () => {
    const {results, errors} = await run(`[
      {files: [['route/www.js', "module.exports = Odac => { Odac.Route.get('/a', () => 1); Odac.Route.ws('/s', () => {}) }"]],
       check: () => null},
      {files: [['route/www.js', "module.exports = () => { throw new Error('half saved') }"]],
       check: (r, Odac) => [r.loading, !!r.routes.www.get['/a'], !!r.wsServer.getRoute('/s', 'www'), Odac.Route.buff === undefined]}
    ]`)
    expect(results[1]).toEqual([false, true, true, true])
    expect(errors.some(e => e.includes('half saved'))).toBe(true)
  })
})
