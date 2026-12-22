const {EventEmitter} = require('events')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {PassThrough} = require('stream')
const StyleWatcher = require('../../../src/Cli/StyleWatcher.js')

// Drives the watcher with processes that say what the real Tailwind CLI says.
describe('StyleWatcher.start()', () => {
  let dir, children, reports, logs, watcher

  const settle = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms))
  const say = async (child, text) => {
    child.stderr.write(text)
    await settle()
  }
  const exit = async (child, code) => {
    child.emit('close', code)
    await settle()
  }
  const isCheck = child => !child.args.includes('--watch=always')
  const messages = () => reports.map(list => list.map(({error}) => error.message))

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odac-style-'))
    fs.writeFileSync(path.join(dir, 'out.css'), 'old')
    children = []
    reports = []
    logs = []
    watcher = new StyleWatcher({
      cli: 'cli.mjs',
      input: path.join(dir, 'app.css'),
      output: path.join(dir, 'out.css'),
      name: 'app.css',
      cwd: dir,
      report: failures => reports.push(failures),
      log: line => logs.push(line),
      spawn: (command, args) => {
        const child = Object.assign(new EventEmitter(), {args, stdout: new PassThrough(), stderr: new PassThrough(), kill: jest.fn()})
        children.push(child)
        return child
      }
    })
    watcher.start()
  })

  afterEach(() => {
    watcher.stop()
    fs.rmSync(dir, {recursive: true, force: true})
  })

  it('neither reports nor checks while the stylesheet compiles', async () => {
    await say(children[0], 'Done in 1ms\nDone in 1ms\n')
    expect(reports).toEqual([])
    expect(children).toHaveLength(1)
  })

  it('keeps the error when a template is saved while the stylesheet is broken', async () => {
    await say(children[0], 'Done in 1ms\n')
    await say(children[0], 'Error: broken\n')
    await say(children[0], 'Done in 1ms\n')
    expect(isCheck(children[1])).toBe(true)
    children[1].stderr.write('Error: broken\n')
    await exit(children[1], 1)
    expect(messages().every(list => list[0] === 'broken')).toBe(true)
  })

  it('clears the error once a separate compile succeeds', async () => {
    await say(children[0], 'Done in 1ms\n')
    await say(children[0], 'Error: broken\n')
    await say(children[0], 'Done in 1ms\n')
    expect(messages()).toEqual([['broken']])
    children[1].stdout.write('old\n')
    await exit(children[1], 0)
    expect(messages()).toEqual([['broken'], []])
    expect(children).toHaveLength(2)
  })

  it('starts the watcher afresh when it did not write the fixed CSS', async () => {
    await say(children[0], 'Done in 1ms\nError: broken\n')
    await say(children[0], 'Done in 1ms\n')
    children[1].stdout.write('new\n')
    await exit(children[1], 0)
    expect(children[0].kill).toHaveBeenCalled()
    expect(isCheck(children[2])).toBe(false)
    await exit(children[0], 1)
    expect(messages().at(-1)).toEqual([])
    expect(children).toHaveLength(3)
  })

  it('does not believe a check that a newer error overtook', async () => {
    await say(children[0], 'Done in 1ms\nError: one\n')
    await say(children[0], 'Done in 1ms\n')
    await say(children[0], 'Error: two\n')
    await exit(children[1], 0)
    expect(messages().at(-1)).toEqual(['two'])
  })

  it('runs one check at a time and one more for what happened meanwhile', async () => {
    await say(children[0], 'Done in 1ms\nError: one\n')
    await say(children[0], 'Done in 1ms\nDone in 1ms\nDone in 1ms\n')
    expect(children).toHaveLength(2)
    children[1].stderr.write('Error: one\n')
    await exit(children[1], 1)
    expect(children).toHaveLength(3)
  })

  it('keeps the error through restarts and clears it with the first complete build', async () => {
    children[0].stderr.write('Error: broken\n')
    await exit(children[0], 1)
    await settle(1000)
    expect(children).toHaveLength(2)
    children[1].stderr.write('Error: broken\n')
    await exit(children[1], 1)
    expect(new Set(messages().flat())).toEqual(new Set(['broken']))
    expect(messages()).not.toContainEqual([])
    await settle(1000)
    await say(children[2], 'Done in 1ms\n')
    expect(messages().at(-1)).toEqual([])
    expect(children).toHaveLength(3)
  })

  it('reports a watcher that ends without naming an error', async () => {
    children[0].stderr.write('Specified input file `app.css` does not exist.\n')
    await exit(children[0], 1)
    expect(messages()).toEqual([['Specified input file `app.css` does not exist.']])
    expect(logs.join('\n')).toContain('Restarting in 1s')
  })

  it('stays stopped', async () => {
    await say(children[0], 'Done in 1ms\nError: one\n')
    await say(children[0], 'Done in 1ms\n')
    watcher.stop()
    expect(children[1].kill).toHaveBeenCalled()
    await exit(children[1], 0)
    await exit(children[0], 1)
    await settle(1000)
    expect(children).toHaveLength(2)
    expect(messages()).toEqual([['one']])
  })
})
