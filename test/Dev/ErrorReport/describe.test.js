const fs = require('fs')
const os = require('os')
const path = require('path')
const ErrorReport = require('../../../src/Dev/ErrorReport.js')
const {RenderError} = require('../../../src/View/Template.js')

describe('ErrorReport.describe()', () => {
  let root, outside, report

  const write = (rel, text) => {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), {recursive: true})
    fs.writeFileSync(file, text)
    return file
  }

  // An error whose stack points at the given places.
  const thrown = (places, message = 'boom') => {
    const error = new TypeError(message)
    error.stack = [`TypeError: ${message}`, ...places.map(([file, line, column = 1]) => `    at fn (${file}:${line}:${column})`)].join('\n')
    return error
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-report-')))
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-outside-')))
    report = new ErrorReport(root)
  })

  afterEach(() => {
    for (const dir of [root, outside]) fs.rmSync(dir, {recursive: true, force: true})
  })

  it('points at the first frame of the app and quotes the lines around it', async () => {
    const file = write('controller/page/a.js', Array.from({length: 20}, (_, i) => `line ${i + 1}`).join('\n'))
    const dependency = write('node_modules/lib/index.js', 'lib')

    const result = await report.describe(
      thrown([
        [dependency, 1],
        [file, 10, 7]
      ]),
      {request: 'GET /a'}
    )

    expect(result).toMatchObject({kind: 'server', name: 'TypeError', message: 'boom', request: 'GET /a'})
    expect(result).toMatchObject({file: 'controller/page/a.js', line: 10, column: 7})
    expect(result.code.map(({line}) => line)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14])
    expect(result.code[4]).toEqual({line: 10, text: 'line 10'})
    expect(result.stack[1]).toBe('fn (controller/page/a.js:10:7)')
  })

  it('reads async and file:// frames', async () => {
    const file = write('class/A.mjs', 'one\ntwo')
    const error = new Error('x')
    error.stack = `Error: x\n    at async file://${file}:2:3`
    expect(await report.describe(error)).toMatchObject({file: 'class/A.mjs', line: 2, column: 3})
  })

  it('takes the place of a syntax error from the header of its stack', async () => {
    const file = write('controller/bad.js', 'const a = ;\n')
    let error
    try {
      new (require('vm').Script)('const a = ;\n', {filename: file})
    } catch (e) {
      error = e
    }
    const result = await report.describe({name: error.name, message: error.message, stack: error.stack})
    expect(result).toMatchObject({name: 'SyntaxError', file: 'controller/bad.js', line: 1})
    expect(result.code).toEqual([{line: 1, text: 'const a = ;'}])
  })

  it.each(['.env', 'odac.json', '.git/config', 'storage/.cache/x.js', 'node_modules/lib/a.js', 'cert.pem'])(
    'never quotes %s',
    async rel => {
      write(rel, 'SECRET=1')
      const result = await report.describe(new Error('x'), {file: rel, line: 1})
      expect(result.code).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('SECRET')
    }
  )

  it('never quotes a file outside the project, not even through a link', async () => {
    const secret = path.join(outside, 'secret.js')
    fs.writeFileSync(secret, 'SECRET')
    fs.symlinkSync(secret, path.join(root, 'link.js'))
    for (const file of [secret, 'link.js', `../${path.basename(outside)}/secret.js`]) {
      const result = await report.describe(new Error('x'), {file, line: 1})
      expect(result.code).toBeUndefined()
    }
  })

  it('names a template with its line and the templates that used it', async () => {
    write('view/components/card.html', '<b>\n{{ x }}\n</b>')
    const error = new RenderError(new ReferenceError('x is not defined'), {
      file: './view/components/card.html',
      line: 2,
      module: null,
      chain: ['./view/content/home.html']
    })
    expect(await report.describe(error)).toMatchObject({
      kind: 'view',
      name: 'ReferenceError',
      file: 'view/components/card.html',
      line: 2,
      usedIn: ['view/content/home.html']
    })
  })

  it('points at the app code a template called, and lists the template', async () => {
    const shop = write('class/Shop.js', 'a\nb\nc')
    const module = 'abc123'
    const error = new RenderError(
      thrown([
        [shop, 3],
        [path.join(root, `storage/.cache/${module}`), 8]
      ]),
      {file: './view/content/cart.html', line: 5, module, chain: []}
    )
    const result = await report.describe(error)
    expect(result).toMatchObject({file: 'class/Shop.js', line: 3, usedIn: ['view/content/cart.html:5']})
    expect(result.stack[1]).toBe('fn (view/content/cart.html:5)')
  })

  it('lists causes and survives a circular chain', async () => {
    const error = new Error('outer', {cause: new Error('inner')})
    error.cause.cause = error
    expect((await report.describe(error)).causes).toEqual(['Error: inner', 'Error: outer'])
  })

  it.each([[undefined], [null], ['text'], [42], [{code: 1}], [Object.create(null)]])('describes the thrown value %p', async value => {
    const result = await report.describe(value)
    expect(typeof result.message).toBe('string')
    expect(result.stack).toEqual([])
  })

  it('survives an error whose properties throw', async () => {
    const hostile = {
      get message() {
        throw new Error('no')
      }
    }
    expect((await report.describe(hostile)).message).toBe('Unreadable thrown value')
  })

  it('strips terminal colours and bounds the message', async () => {
    const result = await report.describe(new Error(`\x1b[31mred\x1b[0m${'x'.repeat(5000)}`))
    expect(result.message.startsWith('redx')).toBe(true)
    expect(result.message.length).toBeLessThan(4100)
  })

  it('gives the same failure the same id and another line another one', async () => {
    const file = write('a.js', '1\n2\n3')
    const [a, b, c] = await Promise.all(
      [
        [file, 1],
        [file, 1],
        [file, 2]
      ].map(place => report.describe(thrown([place])))
    )
    expect(a.id).toBe(b.id)
    expect(a.id).not.toBe(c.id)
  })
})
