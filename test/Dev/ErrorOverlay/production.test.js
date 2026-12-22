const {execFileSync} = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const FRAMEWORK = path.resolve(__dirname, '../../..')

describe('Error overlay in production', () => {
  it.each([
    [{NODE_ENV: 'production', ODAC_DEV: '1'}, false],
    [{NODE_ENV: 'development', ODAC_DEV: '1'}, true]
  ])('loads its modules with %j: %s', (env, expected) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-overlay-load-'))
    fs.mkdirSync(path.join(root, 'route'))
    try {
      const loaded = execFileSync(
        process.execPath,
        [
          '-e',
          `global.__dir = process.cwd()
global.Odac = {Config: {debug: true}}
const route = new (require('${FRAMEWORK}/src/Route.js'))()
global.Odac.Route = route
route.init().then(() => {
  route.stopDevReload()
  const modules = Object.keys(require.cache).filter(file => /ErrorOverlay|ErrorReport/.test(file))
  process.stdout.write(JSON.stringify([route.errorOverlay !== null, modules.length > 0]))
  process.exit(0)
})`
        ],
        {cwd: root, env: {...process.env, ...env}}
      )
      expect(JSON.parse(loaded)).toEqual([expected, expected])
    } finally {
      fs.rmSync(root, {recursive: true, force: true})
    }
  })

  it('keeps its code out of the script production serves', () => {
    const script = fs.readFileSync(path.join(FRAMEWORK, 'client/odac.js'), 'utf8')
    expect(script).not.toMatch(/overlay/i)
  })
})
