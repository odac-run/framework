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
  let documentElement, documentEvents, windowEvents, reload, sources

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
      location: {pathname: '/shop', search: '?p=1', reload},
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
})
