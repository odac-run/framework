const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')
const BuildFailures = require('../../../src/Cli/BuildFailures.js')
const scriptFailures = require('../../../src/Cli/scriptFailures.js')

describe('scriptFailures()', () => {
  it('records where a script does not compile and clears it once it does', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-script-')))
    const file = path.join(dir, 'app.js')
    const failures = new BuildFailures()
    fs.writeFileSync(file, 'let a = 1\nconst = 2\n')
    const context = await esbuild.context({
      absWorkingDir: dir,
      entryPoints: [file],
      bundle: true,
      write: false,
      logLevel: 'silent',
      plugins: [scriptFailures(failures, 'app.js')]
    })
    try {
      await context.rebuild().catch(() => {})
      expect(failures.list()).toEqual([
        {
          error: {name: 'Error', message: expect.stringContaining('Expected identifier')},
          context: {kind: 'js', file: 'app.js', line: 2, column: 7}
        }
      ])
      fs.writeFileSync(file, 'let a = 1\n')
      await context.rebuild()
      expect(failures.list()).toEqual([])
    } finally {
      await context.dispose()
      fs.rmSync(dir, {recursive: true, force: true})
    }
  })
})
