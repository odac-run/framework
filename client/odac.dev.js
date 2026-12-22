/**
 * ODAC error overlay: shows development errors on top of the page.
 *
 * Why a file of its own: client/odac.js is served in production, this never is. The server adds
 * it to pages only under `odac dev` (src/Dev/ErrorOverlay.js). It runs before every other script
 * of the page, lives in a shadow root so neither side's styles reach the other, and writes
 * everything it shows as text: messages and source lines are data, never markup.
 */
;(() => {
  if (window.__odacErrorOverlay) return
  window.__odacErrorOverlay = true

  const KINDS = {
    server: 'Server error',
    view: 'View error',
    load: 'File could not be loaded',
    css: 'Stylesheet does not compile',
    js: 'Script does not compile'
  }

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    dialog, .badge { font: 14px/1.5 system-ui, sans-serif; color: #e8e8ec; background: #17171c; }
    dialog { width: min(960px, calc(100vw - 32px)); max-height: calc(100dvh - 64px); margin: 32px auto auto; padding: 0;
      border: 1px solid #3a3a44; border-top: 4px solid #ff5c5c; border-radius: 10px; overflow: auto; overscroll-behavior: contain; }
    dialog::backdrop { background: rgb(0 0 0 / .6); }
    header { position: sticky; top: 0; display: flex; align-items: center; gap: 8px; padding: 12px 20px; background: #17171c;
      border-bottom: 1px solid #2b2b33; }
    .kind { margin-right: auto; font-weight: 600; color: #ff8a8a; }
    button { font: inherit; color: inherit; background: #2b2b33; border: 1px solid #44444f; border-radius: 6px; padding: 4px 10px; cursor: pointer; }
    button:hover { background: #3a3a44; }
    button:focus-visible, summary:focus-visible, pre:focus-visible, h1:focus-visible { outline: 2px solid #8ab4ff; outline-offset: 2px; }
    main { padding: 16px 20px 20px; }
    h1 { margin: 0 0 12px; font-size: 18px; line-height: 1.4; font-weight: 600; white-space: pre-wrap; overflow-wrap: anywhere; }
    p { margin: 0 0 8px; overflow-wrap: anywhere; color: #b9b9c3; }
    .place, pre, ol { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
    .place { color: #8ab4ff; }
    pre { margin: 0 0 16px; padding: 10px 0; background: #0e0e12; border-radius: 6px; overflow-x: auto; tab-size: 2; }
    pre div { width: max-content; min-width: 100%; padding: 0 14px; }
    pre .number { display: inline-block; min-width: 4ch; margin-right: 14px; text-align: right; color: #83838f; user-select: none; }
    pre .failing { background: #4a1f24; }
    pre .failing .number { color: #ffb3b3; }
    details { margin-top: 12px; }
    summary { cursor: pointer; color: #b9b9c3; }
    ol { margin: 8px 0 0; padding: 0; list-style: none; color: #b9b9c3; overflow-wrap: anywhere; }
    .badge { position: fixed; left: 16px; bottom: 16px; z-index: 2147483647; background: #b3261e; border-color: #ff8a8a; color: #fff; }
    .badge:hover { background: #8c1d18; }
    [hidden] { display: none; }
  `

  const read = () => {
    try {
      return JSON.parse(document.getElementById('odac-dev-overlay')?.textContent || '{}')
    } catch {
      return {}
    }
  }

  const element = (tag, attributes = {}, ...children) => {
    const node = document.createElement(tag)
    for (const [name, value] of Object.entries(attributes)) {
      if (name.startsWith('on')) node.addEventListener(name.slice(2), value)
      else node.setAttribute(name, value)
    }
    node.append(...children)
    return node
  }

  const initial = read()
  // Errors of this page and its requests, until the next update, and errors that stand until fixed.
  let passing = (initial.errors ?? []).map(report => ({report, count: 1}))
  let standing = initial.standing ?? []
  // The page itself failed, so any change on the server is a reason to load it again.
  const pageFailed = passing.length > 0
  const dismissed = new Set()
  let shown = null
  let ui = null
  // What render() drew last. Drawing the same again would drop the keyboard focus and close the stack.
  let drawn = ''

  // A standing error may also be the reason this page failed; it is listed once.
  const list = () => [
    ...passing,
    ...standing.filter(({id}) => !passing.some(({report}) => report.id === id)).map(report => ({report, count: 1}))
  ]

  // Errors outside a request can reach a tab twice: live, and again when its next page connects.
  const SEEN = 'odac-dev-seen'
  const received = new Set()
  const remembered = () => {
    try {
      return JSON.parse(sessionStorage.getItem(SEEN)) ?? []
    } catch {
      return []
    }
  }
  const isNew = once => {
    if (!once) return true
    if (received.has(once) || remembered().includes(once)) return false
    received.add(once)
    // Remembered late: a page being replaced right now did not really show it.
    setTimeout(() => {
      try {
        sessionStorage.setItem(SEEN, JSON.stringify([...remembered(), once].slice(-20)))
      } catch {
        // Storage is blocked: a reload soon after may show the error again.
      }
    }, 3000)
    return true
  }

  const build = () => {
    const host = element('odac-error-overlay', {lang: 'en', dir: 'ltr'})
    const root = host.attachShadow({mode: 'open'})
    // A constructed sheet is not subject to the page's Content-Security-Policy; a <style> is.
    try {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(STYLE)
      root.adoptedStyleSheets = [sheet]
    } catch {
      root.append(element('style', {}, STYLE))
    }
    const kind = element('span', {class: 'kind'})
    const position = element('span', {'aria-live': 'polite'})
    const previous = element('button', {type: 'button', 'aria-label': 'Previous error', onclick: () => step(-1)}, '←')
    const next = element('button', {type: 'button', 'aria-label': 'Next error', onclick: () => step(1)}, '→')
    const close = element('button', {type: 'button', onclick: () => dialog.close()}, 'Close')
    const content = element('main')
    const dialog = element(
      'dialog',
      {'aria-labelledby': 'message', onclose: dismiss},
      element('header', {}, kind, previous, position, next, close),
      content
    )
    const badge = element('button', {type: 'button', class: 'badge', hidden: '', onclick: open})
    root.append(dialog, badge)
    // Beside <body>, so AJAX navigation and scripts that rewrite the body leave it alone.
    document.documentElement.append(host)
    ui = {kind, position, previous, next, content, dialog, badge}
  }

  const step = by => {
    const errors = list()
    const index = errors.findIndex(({report}) => report.id === shown)
    shown = errors[(index + by + errors.length) % errors.length].report.id
    render()
  }

  // Closed by the button, by Esc, or because nothing is left to show.
  const dismiss = () => {
    for (const {report} of list()) dismissed.add(report.id)
    renderBadge()
  }

  const open = () => {
    render()
    if (!ui.dialog.open) ui.dialog.showModal()
    ui.content.querySelector('h1')?.focus()
    renderBadge()
  }

  const renderBadge = () => {
    const {length} = list()
    ui.badge.hidden = length === 0 || ui.dialog.open
    ui.badge.textContent = length === 1 ? '1 error' : `${length} errors`
  }

  const place = ({file, line, column}) => [file, line, line && column].filter(Boolean).join(':')

  const render = () => {
    const errors = list()
    const index = Math.max(
      0,
      errors.findIndex(({report}) => report.id === shown)
    )
    const {report, count} = errors[index]
    shown = report.id
    const state = [shown, count, index, errors.length].join()
    if (state === drawn) return
    drawn = state
    const hadFocus = ui.content.contains(ui.content.getRootNode().activeElement)

    ui.kind.textContent = (KINDS[report.kind] ?? 'Error') + (count > 1 ? ` (${count} times)` : '')
    ui.position.textContent = errors.length > 1 ? `${index + 1} / ${errors.length}` : ''
    ui.previous.hidden = ui.next.hidden = errors.length < 2

    const parts = [element('h1', {id: 'message', tabindex: '-1'}, `${report.name}: ${report.message}`)]
    if (report.file) parts.push(element('p', {class: 'place'}, place(report)))
    if (report.code) {
      const lines = report.code.map(({line, text}) =>
        element('div', line === report.line ? {class: 'failing'} : {}, element('span', {class: 'number'}, String(line)), text || ' ')
      )
      parts.push(element('pre', {tabindex: '0', 'aria-label': 'Source code'}, ...lines))
    }
    for (const used of report.usedIn ?? []) parts.push(element('p', {}, `Used in ${used}`))
    for (const cause of report.causes ?? []) parts.push(element('p', {}, `Caused by ${cause}`))
    if (report.request) parts.push(element('p', {}, `Request: ${report.request}`))
    if (report.stack?.length) {
      const lines = report.stack.map(line => element('li', {}, line))
      parts.push(element('details', {}, element('summary', {}, 'Stack trace'), element('ol', {}, ...lines)))
    }
    ui.content.replaceChildren(...parts)
    if (hadFocus) parts[0].focus()
  }

  // Brings the display in line with the errors; opens it for one the developer has not closed yet.
  const update = () => {
    const errors = list()
    if (!ui) {
      if (errors.length === 0) return
      build()
    }
    if (errors.length === 0) {
      shown = null
      dismissed.clear()
      ui.dialog.close()
      return renderBadge()
    }
    const fresh = errors.find(({report}) => !dismissed.has(report.id))
    if (ui.dialog.open) render()
    else if (fresh) {
      shown = fresh.report.id
      open()
    }
    renderBadge()
  }

  const add = report => {
    const known = passing.find(entry => entry.report.id === report.id)
    if (known) known.count++
    else passing.push({report, count: 1})
    // The same error again, after it was closed, is news: the developer just repeated the action.
    dismissed.delete(report.id)
    update()
  }

  const receive = message => {
    if (message.reload || message.parts) {
      if (pageFailed) return window.location.reload()
      passing = []
      update()
    }
    if (Array.isArray(message.errors)) {
      const known = new Set(list().map(({report}) => report.id))
      standing = message.errors
      // The file saved just now is what the developer is looking for, also when another error is open.
      shown = standing.find(({id}) => !known.has(id))?.id ?? shown
      const ids = new Set(list().map(({report}) => report.id))
      // A fixed error that comes back later is shown again.
      for (const id of dismissed) if (!ids.has(id)) dismissed.delete(id)
      update()
    }
    const isHere = !message.page || message.page === window.location.pathname + window.location.search
    if (message.error && isHere && isNew(message.once)) add(message.error)
    for (const {error, once} of message.held ?? []) if (isNew(once)) add(error)
  }

  // Pages with odac.js get the messages of its stream. Others, such as a bare error page, listen
  // on their own; a failed page also loads again when the server is back after a restart.
  const connect = () => {
    if (window.Odac && document.documentElement.dataset.odacDev !== undefined) return
    let lost = false
    const listen = () => {
      const source = new EventSource('/_odac/dev' + (typeof initial.v === 'number' ? `?v=${initial.v}` : ''))
      source.onopen = () => {
        if (lost && pageFailed) window.location.reload()
        lost = false
      }
      source.onerror = () => {
        lost = true
        // The stream was refused rather than interrupted: the browser does not retry that itself.
        if (source.readyState === EventSource.CLOSED) setTimeout(listen, 2000)
      }
      source.onmessage = event => receive(JSON.parse(event.data))
    }
    listen()
  }

  document.addEventListener('odac:dev', event => receive(event.detail))
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', update)
  else update()
  window.addEventListener('load', connect)
})()
