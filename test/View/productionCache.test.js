const fs = require('fs')
const path = require('path')
const {project} = require('./project')

const READS = ['open', 'readFile', 'stat', 'lstat', 'access', 'readdir']

// A page needs no disk access once it was rendered: its skeleton, views and components, and the
// checks for whether they exist, stay in memory for the life of the process.
describe('View production cache', () => {
  const app = project()
  let reads

  // File system calls for the project's templates since the last reset.
  const templateReads = () =>
    reads
      .flatMap(spy => spy.mock.calls)
      .map(([file]) => path.relative(app.dir, path.resolve(app.dir, String(file))))
      .filter(file => /^(?:view|skeleton)(?:[/\\]|$)/.test(file))

  const reset = () => reads.forEach(spy => spy.mockClear())

  beforeEach(async () => {
    app.setup()
    await app.write('skeleton/main.html', '<html><head></head><body><main>{{ CONTENT }}</main></body></html>')
    await app.write('view/content/home.html', '<h1>{{ title }}</h1><c:card label="{{ title }}" />')
    await app.write('view/components/card.html', '<odac:props label />\n<p>{{ label }}<c:icon /></p>')
    await app.write('view/components/icon.html', '<i></i>')
    reads = READS.map(name => jest.spyOn(fs.promises, name))
  })
  afterEach(app.teardown)

  const options = {variables: {title: 'Hi'}, debug: false}

  it.each([
    ['a full page', () => app.renderPage('home', options), html => html],
    ['an AJAX navigation', () => app.renderAjax('home', options), response => response.output.content]
  ])('reads no template when %s is rendered again', async (_, render, html) => {
    const first = html(await render())
    expect(first).toContain('<h1>Hi</h1><p>Hi<i></i></p>')
    expect(templateReads()).toEqual(expect.arrayContaining([path.join('view', 'content', 'home.html')]))

    // The early hints scan started by the first View runs in the background. With the sources
    // gone afterwards, a second render can only come from memory.
    await new Promise(resolve => setTimeout(resolve, 100))
    fs.rmSync(path.join(app.dir, 'view'), {recursive: true})
    fs.rmSync(path.join(app.dir, 'skeleton'), {recursive: true})
    reset()

    expect(html(await render())).toBe(first)
    expect(templateReads()).toEqual([])
  })

  it('checks for a missing view once', async () => {
    await app.renderPage('missing', options)
    await new Promise(resolve => setTimeout(resolve, 100))
    reset()
    await app.renderPage('missing', options)
    expect(templateReads()).toEqual([])
  })

  it('checks the templates again on every render in debug mode', async () => {
    const debug = {...options, debug: true}
    await app.renderPage('home', debug)
    await new Promise(resolve => setTimeout(resolve, 100))
    reset()
    await app.renderPage('home', debug)
    expect(templateReads()).toEqual(
      expect.arrayContaining([
        path.join('skeleton', 'main.html'),
        path.join('view', 'content', 'home.html'),
        path.join('view', 'components', 'card.html'),
        path.join('view', 'components', 'icon.html')
      ])
    )
  })
})
