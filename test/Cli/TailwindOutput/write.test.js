const {TailwindOutput} = require('../../../src/Cli/TailwindOutput.js')

describe('TailwindOutput.write()', () => {
  let output, errors, lines, done

  beforeEach(() => {
    jest.useFakeTimers()
    errors = []
    lines = []
    done = jest.fn()
    output = new TailwindOutput({error: error => errors.push(error), line: line => lines.push(line), done})
  })

  afterEach(() => jest.useRealTimers())

  it('reads an error that arrives in pieces and in colour', () => {
    output.write('\x1b[34m≈\x1b[39m tailwindcss v4.2.2\n\nErr')
    output.write('or: Cannot apply unknown \x1b[1mutility')
    output.write('\x1b[22m class `a`\n')
    expect(errors).toEqual([])
    jest.advanceTimersByTime(50)
    expect(errors).toEqual([{name: 'Error', message: 'Cannot apply unknown utility class `a`'}])
    expect(lines).toEqual(['Error: Cannot apply unknown \x1b[1mutility\x1b[22m class `a`'])
  })

  it('keeps the lines of one message together and drops its stack', () => {
    output.write('TypeError: first\nsecond\n    at load (/app/plugin.js:1:2)\n')
    output.write('CssSyntaxError: next\nDone in 12ms\n')
    expect(errors).toEqual([
      {name: 'TypeError', message: 'first\nsecond'},
      {name: 'CssSyntaxError', message: 'next'}
    ])
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('reports progress, coloured or not, without passing it on', () => {
    output.write('Done in \x1b[32m880µs\x1b[39m\nDone in 1ms\n')
    expect(done).toHaveBeenCalledTimes(2)
    expect(lines).toEqual([])
  })

  it('does not take other output for an error, and returns it at the end', () => {
    output.write('(node:1) Warning: old API\n')
    expect(output.end()).toBe('(node:1) Warning: old API')
    expect(errors).toEqual([])
  })

  it('handles an error without a line break when the process ends', () => {
    output.write('Error: cut')
    output.end()
    expect(errors).toEqual([{name: 'Error', message: 'cut'}])
  })
})
