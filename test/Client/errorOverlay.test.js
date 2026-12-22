const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')

/**
 * client/odac.dev.js: what the overlay shows for the errors of the page and of the dev stream.
 */
class FakeElement {
  constructor(tag) {
    this.tagName = tag
    this.children = []
    this.attributes = {}
    this.listeners = {}
    this.hidden = false
    this.open = false
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node instanceof FakeElement) node.parent = this
      this.children.push(node)
    }
  }
  replaceChildren(...nodes) {
    if (this.contains(FakeElement.focused)) FakeElement.focused = null
    this.children = []
    this.append(...nodes)
  }
  contains(node) {
    for (let at = node; at; at = at.parent) if (at === this) return true
    return false
  }
  setAttribute(name, value) {
    this.attributes[name] = value
    if (name === 'hidden') this.hidden = true
  }
  addEventListener(name, listener) {
    this.listeners[name] = listener
  }
  attachShadow() {
    const root = new FakeElement('shadow')
    Object.defineProperty(root, 'activeElement', {get: () => FakeElement.focused})
    this.shadow = root
    root.isRoot = true
    return root
  }
  getRootNode() {
    let node = this
    while (node.parent && !node.isRoot) node = node.parent
    return node
  }
  querySelector(tag) {
    return this.all().find(node => node.tagName === tag) ?? null
  }
  all() {
    return this.children.filter(child => child instanceof FakeElement).flatMap(child => [child, ...child.all()])
  }
  focus() {
    FakeElement.focused = this
  }
  showModal() {
    this.open = true
  }
  close() {
    if (!this.open) return
    this.open = false
    this.listeners.close()
  }
  get textContent() {
    return this.children.map(child => (child instanceof FakeElement ? child.textContent : child)).join('')
  }
  set textContent(text) {
    this.children = [text]
  }
}

describe('ODAC error overlay', () => {
  const ORIGIN = 'http://localhost:1071'
  let documentElement, documentEvents, windowEvents, reload, sources, load

  const report = (id, over = {}) => ({
    id,
    kind: 'server',
    name: 'Error',
    message: `message ${id}`,
    usedIn: [],
    causes: [],
    stack: [],
    ...over
  })

  const start = (data, {odac = true} = {}) => {
    jest.resetModules()
    FakeElement.focused = null
    documentEvents = {}
    windowEvents = {}
    sources = []
    reload = jest.fn()
    load = jest.fn(async () => ({ok: false, status: 404}))
    documentElement = new FakeElement('html')
    documentElement.dataset = odac ? {odacDev: '1'} : {}
    global.document = {
      readyState: 'complete',
      documentElement,
      getElementById: () => ({textContent: JSON.stringify(data)}),
      createElement: tag => new FakeElement(tag),
      addEventListener: (name, listener) => (documentEvents[name] = listener)
    }
    global.window = {
      location: {origin: ORIGIN, pathname: '/shop', search: '?p=1', reload},
      fetch: (...args) => load(...args),
      addEventListener: (name, listener) => (windowEvents[name] = listener)
    }
    if (odac) window.Odac = {}
    global.CSSStyleSheet = class {
      replaceSync() {}
    }
    global.EventSource = class {
      static CLOSED = 2
      constructor(url) {
        this.url = url
        sources.push(this)
      }
    }
    require('../../client/odac.dev.js')
    windowEvents.load()
  }

  const push = detail => documentEvents['odac:dev']({detail})
  const root = () => documentElement.children[0]?.shadow
  const dialog = () => root().querySelector('dialog')
  const badge = () => root().children.find(node => node.attributes.class === 'badge')
  const button = text =>
    root()
      .all()
      .find(node => node.tagName === 'button' && node.textContent === text)

  afterEach(() => {
    jest.useRealTimers()
    for (const key of ['document', 'window', 'CSSStyleSheet', 'EventSource']) delete global[key]
  })

  it('adds nothing to a page without errors', () => {
    start({v: 1, errors: [], standing: []})
    expect(documentElement.children).toHaveLength(0)
  })

  it('shows place, code with the failing line, users, causes and request', () => {
    start({
      errors: [
        report('a', {
          file: 'view/content/a.html',
          line: 2,
          column: 5,
          code: [
            {line: 1, text: '<p>'},
            {line: 2, text: '<img onerror=x>'}
          ],
          usedIn: ['view/content/b.html'],
          causes: ['Error: deeper'],
          request: 'GET /a',
          stack: ['fn (a.js:1:1)']
        })
      ]
    })
    expect(dialog().open).toBe(true)
    const text = dialog().textContent
    for (const part of [
      'view/content/a.html:2:5',
      'Used in view/content/b.html',
      'Caused by Error: deeper',
      'Request: GET /a',
      'fn (a.js:1:1)'
    ])
      expect(text).toContain(part)
    const failing = root()
      .all()
      .filter(node => node.attributes.class === 'failing')
    expect(failing.map(node => node.textContent)).toEqual(['2<img onerror=x>'])
    expect(root().querySelector('img')).toBeNull()
  })

  it('shows only the errors of requests made by this page, or by an unknown one', () => {
    start({errors: []})
    push({error: report('other'), page: '/elsewhere'})
    expect(root()).toBeUndefined()
    push({error: report('mine'), page: '/shop?p=1'})
    push({error: report('unknown'), page: null})
    expect(dialog().textContent).toContain('1 / 2')
  })

  it('counts a repeated error instead of listing it again, and reopens for it', () => {
    start({errors: []})
    push({error: report('a')})
    button('Close').listeners.click()
    expect([dialog().open, badge().hidden, badge().textContent]).toEqual([false, false, '1 error'])
    push({error: report('a')})
    expect(dialog().open).toBe(true)
    expect(dialog().textContent).toContain('(2 times)')
  })

  it('steps through several errors', () => {
    start({errors: [report('a'), report('b')]})
    button('→').listeners.click()
    expect(dialog().querySelector('h1').textContent).toBe('Error: message b')
    button('→').listeners.click()
    expect(dialog().querySelector('h1').textContent).toBe('Error: message a')
  })

  it('stays closed while a dismissed standing error is announced again, and reopens when it returns', () => {
    start({errors: [], standing: [report('s', {kind: 'css'})]})
    button('Close').listeners.click()
    push({errors: [report('s', {kind: 'css'})]})
    expect(dialog().open).toBe(false)
    push({errors: []})
    expect(badge().hidden).toBe(true)
    push({errors: [report('s', {kind: 'css'})]})
    expect(dialog().open).toBe(true)
  })

  it('closes when the last error is fixed', () => {
    start({errors: [], standing: [report('s')]})
    push({errors: []})
    expect([dialog().open, badge().hidden]).toEqual([false, true])
  })

  it('forgets request errors when the page refreshes, but not on a stylesheet swap', () => {
    start({errors: []})
    push({error: report('a')})
    push({css: ['/a.css']})
    expect(dialog().open).toBe(true)
    push({parts: '*'})
    expect(dialog().open).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })

  it('keeps the focus when the same errors are announced again', () => {
    start({errors: [report('a')]})
    const heading = dialog().querySelector('h1')
    expect(FakeElement.focused).toBe(heading)
    push({errors: []})
    expect(FakeElement.focused).toBe(heading)
    push({errors: [report('s')]})
    expect(FakeElement.focused).toBe(dialog().querySelector('h1'))
  })

  it('loads a failed page again when something changed', () => {
    start({errors: [report('a')]})
    push({parts: '*'})
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('leaves the stream to odac.js where it is present', () => {
    start({v: 3, errors: [report('a')]})
    expect(sources).toHaveLength(0)
  })

  it('listens itself on a page without odac.js and reloads once the server is back', () => {
    jest.useFakeTimers()
    start({v: 3, errors: [report('a')]}, {odac: false})
    expect(sources[0].url).toBe('/_odac/dev?v=3')
    sources[0].onopen()
    expect(reload).not.toHaveBeenCalled()

    sources[0].readyState = 2
    sources[0].onerror()
    jest.advanceTimersByTime(2000)
    expect(sources).toHaveLength(2)
    sources[1].onopen()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  describe('errors outside a request', () => {
    const storage = blocked => {
      const items = {}
      global.sessionStorage = {
        getItem: key => {
          if (blocked) throw new Error('blocked')
          return items[key] ?? null
        },
        setItem: (key, value) => (items[key] = value)
      }
    }

    beforeEach(() => jest.useFakeTimers())
    afterEach(() => delete global.sessionStorage)

    it('shows one that comes live and in the greeting a single time per tab', () => {
      storage(false)
      start({})
      push({error: report('a'), once: '1'})
      push({errors: [], held: [{error: report('a'), once: '1'}]})
      expect(dialog().textContent).not.toContain('times')
      jest.advanceTimersByTime(3000)

      start({})
      push({errors: [], held: [{error: report('a'), once: '1'}]})
      expect(documentElement.children).toHaveLength(0)
    })

    it('shows it on the next page when this one was being replaced', () => {
      storage(false)
      start({})
      push({error: report('a'), once: '1'})
      jest.clearAllTimers()
      start({})
      push({errors: [], held: [{error: report('a'), once: '1'}]})
      expect(dialog().open).toBe(true)
    })

    it('works where storage is blocked', () => {
      storage(true)
      start({})
      push({error: report('a'), once: '1'})
      expect(() => jest.advanceTimersByTime(3000)).not.toThrow()
      expect(dialog().open).toBe(true)
    })
  })

  it('lists a standing error that failed the page once', () => {
    start({errors: [report('a')], standing: [report('a')]})
    expect(dialog().textContent).not.toContain('1 / 2')
  })

  it('turns to a file that broke while another error is open, and stays there on repeats', () => {
    start({standing: [report('a')]})
    push({errors: [report('a'), report('b')]})
    expect(dialog().querySelector('h1').textContent).toContain('message b')
    push({errors: [report('a'), report('b')]})
    expect(dialog().querySelector('h1').textContent).toContain('message b')
    push({errors: [report('a')]})
    expect(dialog().querySelector('h1').textContent).toContain('message a')
  })

  describe('errors of the browser', () => {
    const BUNDLE = `${ORIGIN}/assets/js/app.js`
    const SOURCE = `import {greet} from './_lib.js'

// The caller.
document.addEventListener('click', () => {
  greet(null)
})
`
    const LIB = `export function greet(user) {
  return user.name
}
`
    const settle = () => new Promise(resolve => setTimeout(resolve, 20))
    const thrown = (stack, over = {}) => ({name: 'TypeError', message: 'bad', stack, ...over})
    const fail = (error, event = {}) =>
      windowEvents.error({error, message: `Uncaught ${error}`, filename: BUNDLE, lineno: 1, colno: 1, ...event})
    const openBadge = () => badge().listeners.click()
    const serve = files => {
      load = jest.fn(async url => ({ok: url in files, status: url in files ? 200 : 404, text: async () => files[url]}))
    }

    // Compiled by the real esbuild, with the options `odac dev` uses, into the project layout.
    const bundle = async sourcemap => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-map-')))
      try {
        fs.mkdirSync(path.join(root, 'view/js'), {recursive: true})
        fs.writeFileSync(path.join(root, 'view/js/app.js'), SOURCE)
        fs.writeFileSync(path.join(root, 'view/js/_lib.js'), LIB)
        const {outputFiles} = await esbuild.build({
          entryPoints: [path.join(root, 'view/js/app.js')],
          outfile: path.join(root, 'public/assets/js/app.js'),
          bundle: true,
          format: 'iife',
          sourcemap,
          write: false
        })
        const files = Object.fromEntries(outputFiles.map(file => [`${ORIGIN}/assets/js/${path.basename(file.path)}`, file.text]))
        const at = needle => {
          const before = files[BUNDLE].slice(0, files[BUNDLE].indexOf(needle)).split('\n')
          return `${BUNDLE}:${before.length}:${before.at(-1).length + 1}`
        }
        return {files, inner: at('user.name'), outer: at('greet(null)')}
      } finally {
        fs.rmSync(root, {recursive: true, force: true})
      }
    }

    it.each([
      ['Chrome', (inner, outer) => `TypeError: bad\n    at greet (${inner})\n    at HTMLDocument.<anonymous> (${outer})`],
      ['Firefox', (inner, outer) => `greet@${inner}\nsetTimeout handler*later@${outer}\n`],
      ['Safari', (inner, outer) => `greet@${inner}\n${outer}\n[native code]`]
    ])('shows the original line for a %s stack', async (browser, stack) => {
      const {files, inner, outer} = await bundle(true)
      start({})
      serve(files)
      fail(thrown(stack(inner, outer)))
      await settle()
      expect(dialog().open).toBe(false)
      expect(badge().hidden).toBe(false)
      openBadge()
      const text = dialog().textContent
      expect(text).toContain('Browser error')
      expect(text).toContain('TypeError: bad')
      expect(text).toContain('view/js/_lib.js:2:10')
      expect(text).toContain('view/js/app.js:5:3')
      expect(text).not.toContain('handler*')
      const failing = dialog()
        .all()
        .find(node => node.attributes.class === 'failing')
      expect(failing.textContent).toBe('2  return user.name')
    })

    it('reads an inline source map', async () => {
      const {files, inner} = await bundle('inline')
      start({})
      serve(files)
      fail(thrown(`greet@${inner}`))
      await settle()
      openBadge()
      expect(dialog().textContent).toContain('view/js/_lib.js:2:10')
    })

    it('shows the compiled line without a source map, also of a minified script', async () => {
      start({})
      serve({[BUNDLE]: `${'a;'.repeat(400)}fail();${'b;'.repeat(400)}`})
      fail(thrown(`x@${BUNDLE}:1:801`))
      await settle()
      openBadge()
      expect(dialog().textContent).toContain('/assets/js/app.js:1:801')
      expect(dialog().querySelector('pre').textContent).toContain('fail();')
      expect(dialog().querySelector('pre').textContent.length).toBeLessThan(400)
    })

    it('never requests a page, another origin or its own files for a stack', async () => {
      start({})
      serve({})
      fail(thrown(`a@${ORIGIN}/shop?p=1:12:5\nb@https://cdn.test/lib.js:1:2\nc@${ORIGIN}/assets/js/odac.js:3:4`))
      await settle()
      openBadge()
      expect(dialog().textContent).toContain('/shop:12:5')
      expect(load).not.toHaveBeenCalled()
    })

    it('uses the place of the event for a script that does not parse', async () => {
      start({})
      serve({[BUNDLE]: 'ok()\nconst = 1\n'})
      fail({name: 'SyntaxError', message: 'Unexpected token', stack: 'SyntaxError: Unexpected token'}, {lineno: 2, colno: 7})
      await settle()
      openBadge()
      expect(dialog().textContent).toContain('/assets/js/app.js:2:7')
    })

    it.each([
      ['an extension', () => fail(thrown('at x (chrome-extension://abc/content.js:1:2)'), {filename: ''})],
      ['an extension around page code', () => fail(thrown(`x@moz-extension://a-b/c.js:1:2\ny@${BUNDLE}:1:2`))],
      ['another origin', () => fail(thrown('x@https://cdn.test/lib.js:1:2'), {filename: 'https://cdn.test/lib.js'})],
      ['an opaque script', () => fail(null, {message: 'Script error.', filename: '', lineno: 0, colno: 0})],
      ['a ResizeObserver notice', () => fail(undefined, {message: 'ResizeObserver loop completed with undelivered notifications.'})],
      ['the overlay itself', () => fail(thrown(`x@${ORIGIN}/_odac/dev/overlay.js:1:2`))]
    ])('ignores %s', (name, act) => {
      start({})
      act()
      expect(root()).toBeUndefined()
    })

    it('shows an error a library of another origin throws for the page', async () => {
      start({})
      fail(thrown(`x@https://cdn.test/lib.js:1:2\ny@${BUNDLE}:7:3`))
      await settle()
      openBadge()
      expect(dialog().querySelector('p').textContent).toBe('/assets/js/app.js:7:3')
    })

    it.each([
      ['plain text', 'Error: plain text'],
      [undefined, 'Error: Thrown value: undefined'],
      [null, 'Error: Thrown value: null'],
      [{code: 7}, 'Error: Thrown value: {"code":7}'],
      [
        {
          get message() {
            throw new Error('no')
          }
        },
        'Error: Unreadable thrown value'
      ],
      [{name: 'Error', message: 'outer', cause: {name: 'RangeError', message: 'inner'}}, 'Caused by RangeError: inner']
    ])('describes the rejection %#', (reason, expected) => {
      start({})
      windowEvents.unhandledrejection({reason})
      openBadge()
      expect(dialog().textContent).toContain(expected)
    })

    it('counts an error in a loop without redrawing it or reading its script again', async () => {
      start({})
      const error = thrown(`x@${BUNDLE}:1:2`)
      fail(error)
      await settle()
      openBadge()
      const drawn = dialog().querySelector('h1')
      const calls = load.mock.calls.length
      for (let i = 0; i < 99; i++) fail(error)
      expect(dialog().textContent).toContain('Browser error (100 times)')
      expect(dialog().querySelector('h1')).toBe(drawn)
      expect(load).toHaveBeenCalledTimes(calls)
      button('Close').listeners.click()
      fail(error)
      expect(dialog().open).toBe(false)
      expect(badge().textContent).toBe('1 error')
    })

    it('is bounded when every message differs', () => {
      start({})
      for (let i = 0; i < 50; i++) windowEvents.unhandledrejection({reason: `e${i}`})
      expect(badge().textContent).toBe('20 errors')
    })

    it('stays behind a server error, which still opens at once', () => {
      start({})
      windowEvents.unhandledrejection({reason: 'browser'})
      push({errors: [report('server')]})
      expect(dialog().open).toBe(true)
      expect(dialog().textContent).toContain('message server')
      windowEvents.unhandledrejection({reason: 'later'})
      expect(dialog().textContent).toContain('message server')
      button('Close').listeners.click()
      windowEvents.unhandledrejection({reason: 'newest'})
      openBadge()
      expect(dialog().textContent).toContain('newest')
    })

    it('is forgotten when the page refreshes, and listed again if it returns', () => {
      start({})
      windowEvents.unhandledrejection({reason: 'again'})
      push({parts: ['content']})
      expect(badge().hidden).toBe(true)
      windowEvents.unhandledrejection({reason: 'again'})
      expect(badge().textContent).toBe('1 error')
    })

    it('waits for the document while the page is being parsed', () => {
      start({})
      document.readyState = 'loading'
      windowEvents.unhandledrejection({reason: 'early'})
      expect(root()).toBeUndefined()
      document.readyState = 'interactive'
      windowEvents.unhandledrejection({reason: 'early'})
      expect(badge().hidden).toBe(false)
    })
  })
})
