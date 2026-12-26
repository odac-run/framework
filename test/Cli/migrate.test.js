const {spawnSync} = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const knex = require('knex')

const FRAMEWORK = path.resolve(__dirname, '../..')
const BIN = path.join(FRAMEWORK, 'bin/odac.js')

// Runs the real CLI against a SQLite app: a migration file must find the same `Odac` under
// `odac migrate` as it does during the automatic migration at startup.

const ITEMS = `module.exports = {columns: {id: {type: 'nanoid', primary: true}, name: {type: 'string'}, note: {type: 'text'}}}`

// Every test starts the CLI at least once.
jest.setTimeout(60000)

describe('odac migrate', () => {
  let root

  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), {recursive: true})
    fs.writeFileSync(path.join(root, rel), text)
  }

  const writeConfig = (config = {}) =>
    write('odac.json', JSON.stringify({database: {type: 'sqlite', filename: './app.sqlite3'}, encrypt: {key: '${APP_KEY}'}, ...config}))

  const odac = (args, env = {}) => {
    const result = spawnSync(process.execPath, [BIN, ...args], {
      cwd: root,
      env: {...process.env, NODE_ENV: 'development', ...env},
      encoding: 'utf8',
      timeout: 30000
    })
    // A null status means the command never exited and was killed.
    return {status: result.status, output: result.stdout + result.stderr}
  }

  const query = async callback => {
    const db = knex({client: 'sqlite3', connection: {filename: path.join(root, 'app.sqlite3')}, useNullAsDefault: true})
    try {
      return await callback(db)
    } finally {
      await db.destroy()
    }
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'odac-migrate-')))
    write('.env', 'APP_KEY=app-secret-key\n')
    write('schema/items.js', ITEMS)
    writeConfig()
  })

  afterEach(() => fs.rmSync(root, {recursive: true, force: true}))

  it('gives up() and down() the Odac helpers, the configuration and the connections', async () => {
    write(
      'migration/20260101_001_items.js',
      `module.exports = {
        async up(db) {
          await db('items').insert({id: Odac.DB.nanoid(), name: Odac.Var('Çok İyi').slug(), note: Odac.Config.database.type})
        },
        async down() {
          await Odac.DB.items.where('name', Odac.Var('Çok İyi').slug()).delete()
        },
        transaction: false
      }`
    )

    const up = odac(['migrate'])
    expect(up).toMatchObject({status: 0, output: expect.stringContaining('20260101_001_items.js')})
    expect(await query(db => db('items').select())).toEqual([{id: expect.stringMatching(/^.{21}$/), name: 'cok-iyi', note: 'sqlite'}])

    expect(odac(['migrate:rollback'])).toMatchObject({status: 0})
    expect(await query(db => db('items').select())).toEqual([])
  })

  it('encrypts with the key of the application', async () => {
    write(
      'migration/20260101_001_secret.js',
      `module.exports = {async up(db) { await db('items').insert({id: 'a', note: Odac.Var('plain').encrypt()}) }}`
    )
    expect(odac(['migrate'])).toMatchObject({status: 0})

    const {note} = await query(db => db('items').first())
    const key = require('crypto').createHash('sha256').update('app-secret-key').digest()
    const Var = require('../../src/Var.js')
    expect(new Var(note).decrypt(key)).toBe('plain')
  })

  it('opens Storage and Ipc for migration files and commits what they write', () => {
    const migration = body => `module.exports = {async up() { ${body} }}`
    write('migration/20260101_001_put.js', migration(`Odac.Storage.put('k', 'stored'); await Odac.Ipc.set('i', 'shared')`))
    write('migration/20260101_002_get.js', migration(`console.log('ipc=' + (await Odac.Ipc.get('i')))`))
    expect(odac(['migrate'])).toMatchObject({status: 0, output: expect.stringContaining('ipc=shared')})

    write('migration/20260101_003_read.js', migration(`console.log('storage=' + Odac.Storage.get('k'))`))
    expect(odac(['migrate'])).toMatchObject({status: 0, output: expect.stringContaining('storage=stored')})
  })

  it('leaves buffered writes checkpointed by a running server alone', async () => {
    const key = `'wb:u:default:items:{"id":"a"}'`
    write(
      'migration/20260101_001_put.js',
      `module.exports = {async up(db) { await db('items').insert({id: 'a', name: 'old'}); Odac.Storage.put(${key}, {name: 'buffered'}) }}`
    )
    expect(odac(['migrate'])).toMatchObject({status: 0})

    write('migration/20260101_002_get.js', `module.exports = {async up() { console.log('checkpoint=' + Odac.Storage.get(${key})?.name) }}`)
    expect(odac(['migrate'])).toMatchObject({status: 0, output: expect.stringContaining('checkpoint=buffered')})
    expect(await query(db => db('items').first())).toMatchObject({name: 'old'})
  })

  it('reports a failing migration, exits with 1 and records nothing', async () => {
    write(
      'migration/20260101_001_fail.js',
      `module.exports = {async up(db) { await db('items').insert({id: 'a'}); setInterval(() => {}, 1000); throw new Error('broken step') }}`
    )
    expect(odac(['migrate'])).toMatchObject({status: 1, output: expect.stringContaining('Migration error: broken step')})
    expect(await query(db => db('items').select())).toEqual([])
    expect(await query(db => db('_odac_migrations').where('type', 'file'))).toEqual([])
  })

  it('stops before touching the database when Redis is unreachable', () => {
    writeConfig({
      ipc: {driver: 'redis'},
      database: {type: 'sqlite', filename: './app.sqlite3', redis: {default: {url: 'redis://127.0.0.1:1'}}}
    })
    // Stands in for the optional redis package: quit() of a client that never connected hangs.
    write(
      'stub/redis/index.js',
      `exports.createClient = () => ({
        connect: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1') },
        quit: () => new Promise(() => {})
      })`
    )
    expect(odac(['migrate'], {NODE_PATH: path.join(root, 'stub')})).toMatchObject({
      status: 1,
      output: expect.stringContaining('connect ECONNREFUSED 127.0.0.1:1')
    })
    expect(fs.existsSync(path.join(root, 'app.sqlite3'))).toBe(false)
  })

  it('migrate:status loads schema files that use Odac without opening Storage or Ipc', () => {
    writeConfig({ipc: {driver: 'redis'}})
    write('schema/items.js', `const type = Odac.Config.database.type\n${ITEMS.replace("'text'", "type === 'sqlite' ? 'text' : 'json'")}`)
    write('migration/20260101_001_items.js', 'module.exports = {async up() {}}')
    expect(odac(['migrate:status'])).toMatchObject({status: 0, output: expect.stringContaining('20260101_001_items.js')})
    expect(fs.existsSync(path.join(root, 'storage'))).toBe(false)
  })

  it('applies destructive changes in production only when allowed by flag or config', async () => {
    expect(odac(['migrate'])).toMatchObject({status: 0})
    write('schema/items.js', ITEMS.replace(`, note: {type: 'text'}`, ''))
    const hasNote = () => query(db => db.schema.hasColumn('items', 'note'))
    const production = {NODE_ENV: 'production'}

    expect(odac(['migrate'], production)).toMatchObject({status: 0})
    expect(await hasNote()).toBe(true)
    expect(odac(['migrate', '--allow-destructive'], production)).toMatchObject({status: 0})
    expect(await hasNote()).toBe(false)

    write('schema/items.js', ITEMS)
    expect(odac(['migrate'], production)).toMatchObject({status: 0})
    write('schema/items.js', ITEMS.replace(`, note: {type: 'text'}`, ''))
    writeConfig({migration: {allowDestructive: true}})
    expect(odac(['migrate'], production)).toMatchObject({status: 0})
    expect(await hasNote()).toBe(false)
  })

  it('migrates only the connection given with --db', async () => {
    writeConfig({
      database: {default: {type: 'sqlite', filename: './app.sqlite3'}, other: {type: 'sqlite', filename: './other.sqlite3'}}
    })
    write('schema/other/logs.js', ITEMS)
    expect(odac(['migrate', '--db=other'])).toMatchObject({status: 0, output: expect.stringContaining('logs')})
    expect(await query(db => db.schema.hasTable('items'))).toBe(false)
  })

  it.each([
    ['is missing', () => fs.rmSync(path.join(root, 'odac.json')), 'No odac.json found'],
    ['is not valid JSON', () => write('odac.json', '{broken'), 'Failed to parse odac.json'],
    ['has no database', () => write('odac.json', '{}'), 'No database configuration found']
  ])('exits with 1 when odac.json %s', (_, arrange, message) => {
    arrange()
    expect(odac(['migrate'])).toMatchObject({status: 1, output: expect.stringContaining(message)})
    expect(fs.existsSync(path.join(root, 'storage'))).toBe(false)
  })
})
