const ErrorOverlay = require('../../../src/Dev/ErrorOverlay.js')

describe('ErrorOverlay standing errors', () => {
  let overlay, sent

  beforeEach(() => {
    sent = []
    overlay = new ErrorOverlay({root: process.cwd(), send: message => sent.push(message)})
  })

  const messages = () => overlay.message().errors.map(({message}) => message)

  it('keeps an error until it is resolved and tells the tabs both times', async () => {
    await overlay.report('a.js', new Error('one'), {kind: 'load'})
    expect(sent.at(-1).errors[0]).toMatchObject({message: 'one', kind: 'load'})
    overlay.resolve('a.js')
    expect(sent.at(-1)).toEqual({errors: []})
    expect(sent).toHaveLength(2)
  })

  it('is silent when the same failure repeats or an unknown key is resolved', async () => {
    const error = new Error('one')
    await overlay.report('a.js', error)
    await overlay.report('a.js', error)
    overlay.resolve('other.js')
    expect(sent).toHaveLength(1)
  })

  it('replaces the error of a key', async () => {
    await overlay.report('a.js', new Error('one'))
    await overlay.report('a.js', new Error('two'))
    expect(messages()).toEqual(['two'])
  })

  it('does not bring back an error resolved while it was being described', async () => {
    const pending = overlay.report('a.js', new Error('one'))
    overlay.resolve('a.js')
    await pending
    expect(messages()).toEqual([])
    expect(sent).toEqual([])
  })

  it('is bounded', async () => {
    for (let i = 0; i < 60; i++) await overlay.report(`${i}.js`, new Error(`e${i}`))
    expect(messages()).toHaveLength(50)
  })
})
