const {execFile} = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

// `odac build` compiles view/css/*.css with Tailwind. File names and the project path are
// passed as arguments, never through a shell: a file named `a$(touch PWNED).css` used to run
// the embedded command.

const BIN = path.resolve(__dirname, '../../bin/odac.js')
const NODE_MODULES = path.resolve(__dirname, '../../node_modules')

describe('odac build', () => {
  let dir

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac build '))
    fs.mkdirSync(path.join(dir, 'view/css'), {recursive: true})
    fs.symlinkSync(NODE_MODULES, path.join(dir, 'node_modules'), 'dir')
  })

  afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true})
  })

  const build = () =>
    new Promise((resolve, reject) =>
      execFile(process.execPath, [BIN, 'build'], {cwd: dir, timeout: 60000}, (err, stdout, stderr) =>
        err ? reject(new Error(stderr || err.message)) : resolve(stdout)
      )
    )

  it('compiles CSS whose name contains shell syntax without running it', async () => {
    const name = 'a$(touch PWNED)`touch PWNED2`.css'
    fs.writeFileSync(path.join(dir, 'view/css', name), '@import "tailwindcss";\n')

    await build()

    expect(fs.existsSync(path.join(dir, 'PWNED'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'PWNED2'))).toBe(false)
    expect(fs.statSync(path.join(dir, 'public/assets/css', name)).size).toBeGreaterThan(0)
  }, 70000)

  // `odac dev` writes a source map with the full source next to every bundle, and public/ is served as it is.
  describe('source maps left by odac dev', () => {
    const SECRET = 'original source comment'
    const assets = () => path.join(dir, 'public/assets/js')
    const devMap = source => JSON.stringify({version: 3, sources: [`../../../${source}`], sourcesContent: [`// ${SECRET}`], mappings: ''})
    const published = () => fs.readdirSync(assets()).map(name => fs.readFileSync(path.join(assets(), name), 'utf8'))

    beforeEach(() => {
      fs.mkdirSync(path.join(dir, 'view/js'))
      fs.mkdirSync(assets(), {recursive: true})
      fs.writeFileSync(path.join(dir, 'view/js/app.js'), `// ${SECRET}\nconsole.log(1)\n`)
      fs.writeFileSync(path.join(assets(), 'app.js.map'), devMap('view/js/app.js'))
    })

    it('are not published, also not those of a script that was removed since', async () => {
      fs.writeFileSync(path.join(assets(), 'removed.js.map'), devMap('view/js/removed.ts'))
      await build()
      expect(fs.readdirSync(assets())).toEqual(['app.js'])
      expect(published().join()).not.toContain(SECRET)
    }, 70000)

    it('are removed when no script is left', async () => {
      fs.rmSync(path.join(dir, 'view/js'), {recursive: true})
      await build()
      expect(fs.readdirSync(assets())).toEqual([])
    }, 70000)

    it('do not take files of others with them', async () => {
      fs.writeFileSync(path.join(assets(), 'vendor.js.map'), devMap('src/vendor.js'))
      fs.writeFileSync(path.join(assets(), 'broken.js.map'), 'not json')
      await build()
      expect(fs.readdirSync(assets()).sort()).toEqual(['app.js', 'broken.js.map', 'vendor.js.map'])
    }, 70000)

    it('are replaced when the project asks for source maps', async () => {
      fs.writeFileSync(path.join(dir, 'odac.json'), '{"js": {"sourcemap": true}}')
      await build()
      const map = JSON.parse(fs.readFileSync(path.join(assets(), 'app.js.map'), 'utf8'))
      expect(map.mappings).not.toBe('')
    }, 70000)
  })
})
