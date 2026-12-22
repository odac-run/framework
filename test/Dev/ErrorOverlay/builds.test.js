const ErrorOverlay = require('../../../src/Dev/ErrorOverlay.js')

const failure = (message, line = 1) => ({error: {name: 'Error', message}, context: {kind: 'js', file: 'view/js/app.js', line}})

describe('ErrorOverlay.builds()', () => {
  let overlay, sent

  beforeEach(() => {
    sent = []
    overlay = new ErrorOverlay({root: process.cwd(), send: message => sent.push(message.errors.map(({message}) => message))})
  })

  it('turns one mistake into another without an empty list between', async () => {
    await overlay.builds([failure('one'), failure('two')])
    await overlay.builds([failure('three')])
    await overlay.builds([])
    expect(sent).toEqual([['one', 'two'], ['three'], []])
  })

  it('is silent when the list is given again', async () => {
    await overlay.builds([failure('one')])
    await overlay.builds([failure('one')])
    expect(sent).toHaveLength(1)
  })

  it('shows the latest list when they overlap', async () => {
    await Promise.all([overlay.builds([failure('one')]), overlay.builds([])])
    expect(overlay.message().errors).toEqual([])
    expect(sent).toEqual([])
  })

  it('lists a file that breaks two scripts once, next to other standing errors', async () => {
    await overlay.report('a.js', new Error('load'))
    await overlay.builds([failure('shared'), failure('shared')])
    expect(sent.at(-1)).toEqual(['load', 'shared'])
    expect(overlay.greeting().errors).toHaveLength(2)
  })
})
