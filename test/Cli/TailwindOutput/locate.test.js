const fs = require('fs')
const os = require('os')
const path = require('path')
const {locate} = require('../../../src/Cli/TailwindOutput.js')

describe('TailwindOutput locate()', () => {
  let dir, input

  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text)
  const place = async (message, name = 'Error') => (await locate({name, message}, input)).context

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac css: '))
    input = path.join(dir, 'app.css')
  })

  afterEach(() => fs.rmSync(dir, {recursive: true, force: true}))

  it('reads the place of a syntax error', async () => {
    const {error, context} = await locate({name: 'CssSyntaxError', message: `${input}:2:20: Missing opening {`}, input)
    expect(error).toEqual({name: 'CssSyntaxError', message: 'Missing opening {'})
    expect(context).toEqual({kind: 'css', file: input, line: 2, column: 20})
  })

  it('finds an unknown class in @apply, not in comments, selectors or longer names', async () => {
    write('app.css', '/* @apply nope; */\n.nope {\n  @apply nope-2 flex;\n  @apply flex\n    nope;\n}\n')
    expect(await place('Cannot apply unknown utility class `nope`')).toEqual({kind: 'css', file: input, line: 5, column: 5})
  })

  it('looks in imported files, also when they import each other', async () => {
    write('app.css', '@import "tailwindcss";\n@import url("./_a.css");\n')
    write('_a.css', "@import './app.css';\n.a { @apply hover:nope; }\n")
    const file = path.join(dir, '_a.css')
    expect(await place('Cannot apply utility class `hover:nope` because…')).toEqual({kind: 'css', file, line: 2, column: 13})
  })

  it('finds an import that does not resolve and an unknown theme value', async () => {
    write('app.css', '@import "./gone.css";\n.a { color: theme(colors.x); }\n')
    expect(await place(`Can't resolve './gone.css' in '${dir}'`)).toMatchObject({line: 1, column: 10})
    expect(await place('Could not resolve value for theme function: `theme(colors.x)`. Consider')).toMatchObject({line: 2, column: 13})
  })

  it('names only the stylesheet when the place is unknown', async () => {
    write('app.css', '.a { @variant nope { color: red } }\n')
    expect(await place('Cannot use `@variant` with unknown variant: nope')).toEqual({kind: 'css', file: input})
    expect(await place('Cannot apply unknown utility class `other`')).toEqual({kind: 'css', file: input})
    fs.rmSync(input)
    expect(await place('Cannot apply unknown utility class `other`')).toEqual({kind: 'css', file: input})
  })
})
