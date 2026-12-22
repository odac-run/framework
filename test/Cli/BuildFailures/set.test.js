const BuildFailures = require('../../../src/Cli/BuildFailures.js')

const failure = message => ({error: {name: 'Error', message}, context: {kind: 'css'}})

describe('BuildFailures.set()', () => {
  let failures, calls

  beforeEach(() => {
    failures = new BuildFailures()
    calls = []
    failures.onChange(list => calls.push(list.map(({error}) => error.message)))
  })

  it('passes the whole list on with every change', () => {
    failures.set('css:app.css', [failure('one')])
    failures.set('js:app.js', [failure('two'), failure('three')])
    failures.set('css:app.css', [])
    expect(calls).toEqual([['one'], ['one', 'two', 'three'], ['two', 'three']])
    expect(failures.list()).toHaveLength(2)
  })

  it('is silent when nothing changed', () => {
    failures.set('css:app.css', [])
    failures.set('css:app.css', [failure('one')])
    failures.set('css:app.css', [failure('one')])
    expect(calls).toEqual([['one']])
  })
})
