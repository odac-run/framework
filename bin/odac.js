#!/usr/bin/env node

const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const {execSync, spawnSync} = require('node:child_process')
const cluster = require('node:cluster')
const {buildConnections} = require('../src/Database/ConnectionFactory')
const {copyTemplate} = require('../src/Cli/Scaffold')
const BuildFailures = require('../src/Cli/BuildFailures')
const StyleWatcher = require('../src/Cli/StyleWatcher')
const scriptFailures = require('../src/Cli/scriptFailures')
const removeDevSourceMaps = require('../src/Cli/devSourceMaps')

const command = process.argv[2]
const args = process.argv.slice(3)

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
})

const ask = question => new Promise(resolve => rl.question(question, answer => resolve(answer.trim())))

/**
 * Interactive selection menu for CLI.
 * @param {string} title Menu title
 * @param {string[]} options List of choice strings
 * @returns {Promise<number>} Selected index
 */
const select = async (title, options) => {
  if (!process.stdout.isTTY) return 0

  return new Promise(resolve => {
    let current = 0
    const hideCursor = '\u001B[?25l'
    const showCursor = '\u001B[?25h'

    // Calculate total lines the title occupies
    const titleLines = title.split('\n')
    const totalLines = titleLines.length + options.length

    const render = () => {
      // Clear all lines we previously wrote
      titleLines.forEach(line => {
        process.stdout.write('\r\x1b[K' + line + '\n')
      })
      options.forEach((opt, i) => {
        const line = i === current ? `\x1b[36m  ❯ ${opt}\x1b[0m` : `    ${opt}`
        process.stdout.write('\r\x1b[K' + line + '\n')
      })
      process.stdout.write(`\x1b[${totalLines}A`) // Move back to the very start
    }

    process.stdout.write(hideCursor)
    if (!process.stdin.isRaw) {
      process.stdin.setRawMode(true)
      process.stdin.resume()
    }
    readline.emitKeypressEvents(process.stdin)

    render()

    const onKey = (str, key) => {
      if (key.name === 'up') {
        current = current > 0 ? current - 1 : options.length - 1
        render()
      } else if (key.name === 'down') {
        current = current < options.length - 1 ? current + 1 : 0
        render()
      } else if (key.name === 'return' || key.name === 'enter') {
        cleanup()
        process.stdout.write(`\x1b[${totalLines}B\n`) // Move down past everything
        resolve(current)
      } else if (key.ctrl && key.name === 'c') {
        cleanup()
        process.exit()
      }
    }

    const cleanup = () => {
      process.stdin.removeListener('keypress', onKey)
      if (process.stdin.isRaw) process.stdin.setRawMode(false)
      process.stdout.write(showCursor)
    }

    process.stdin.on('keypress', onKey)
  })
}

/**
 * Resolves Tailwind CSS paths and ensures required directories/files exist.
 * Supports multiple CSS entry points from 'view/css'.
 * @returns {Array<{ input: string, cssOutput: string, isCustom: boolean, name: string }>}
 */
/**
 * Path of the Tailwind CLI entry script, preferring the project's own install.
 * Why: the CLI runs as `node <entry> ...args` without a shell, so CSS file names and project
 * paths (spaces, quotes, $(...)) are passed as plain arguments instead of being interpreted
 * by sh. @tailwindcss/cli is a dependency of ODAC, so it always resolves.
 * @returns {string}
 */
function tailwindCli() {
  const pkgPath = require.resolve('@tailwindcss/cli/package.json', {paths: [process.cwd(), __dirname]})
  const {bin} = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  return path.join(path.dirname(pkgPath), typeof bin === 'string' ? bin : bin.tailwindcss)
}

function getTailwindConfigs() {
  const cssDir = path.join(process.cwd(), 'view/css')
  const cacheDir = path.join(process.cwd(), 'storage/.cache')
  const defaultCssInput = path.join(cacheDir, 'tailwind.css')
  const defaultCssOutput = path.join(process.cwd(), 'public/assets/css/app.css')

  const configs = []

  // Scan for custom CSS files
  if (fs.existsSync(cssDir) && fs.lstatSync(cssDir).isDirectory()) {
    const files = fs.readdirSync(cssDir).filter(file => file.endsWith('.css'))

    files.forEach(file => {
      const input = path.join(cssDir, file)
      const cssOutput = path.join(process.cwd(), 'public/assets/css', file)

      // Ensure output directory exists
      const cssOutputDir = path.dirname(cssOutput)
      fs.mkdirSync(cssOutputDir, {recursive: true})

      configs.push({
        input,
        cssOutput,
        isCustom: true,
        name: file
      })
    })
  }

  // Fallback to default if no custom files found
  if (configs.length === 0) {
    fs.mkdirSync(cacheDir, {recursive: true})
    try {
      fs.writeFileSync(defaultCssInput, '@import "tailwindcss";', {flag: 'wx'})
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }

    const cssOutputDir = path.dirname(defaultCssOutput)
    fs.mkdirSync(cssOutputDir, {recursive: true})

    configs.push({
      input: defaultCssInput,
      cssOutput: defaultCssOutput,
      isCustom: false,
      name: 'Default'
    })
  }

  return configs
}

/**
 * Resolves JS/TS entry points from 'view/js' and returns esbuild-compatible configs.
 * Supports multiple entry points: each .js/.ts/.mjs/.mts file in view/js/ becomes a separate bundle.
 * Why: Mirrors the Tailwind CSS pipeline pattern for zero-config frontend asset compilation.
 * @returns {Array<{ input: string, output: string, name: string }>}
 */
function getJsConfigs() {
  const jsDir = path.join(process.cwd(), 'view/js')
  const outputDir = path.join(process.cwd(), 'public/assets/js')
  const configs = []

  if (!fs.existsSync(jsDir) || !fs.lstatSync(jsDir).isDirectory()) return configs

  const validExtensions = ['.ts', '.js', '.mts', '.mjs']
  const files = fs.readdirSync(jsDir).filter(file => {
    const fullPath = path.join(jsDir, file)
    if (!fs.lstatSync(fullPath).isFile()) return false
    const ext = path.extname(file).toLowerCase()
    return validExtensions.includes(ext) && !file.startsWith('_')
  })

  fs.mkdirSync(outputDir, {recursive: true})

  for (const file of files) {
    const input = path.join(jsDir, file)
    const baseName = path.basename(file, path.extname(file))
    const output = path.join(outputDir, `${baseName}.js`)

    configs.push({input, output, name: file})
  }

  return configs
}

/**
 * Reads the project's odac.json and returns the js pipeline configuration.
 * Merges user config with sensible defaults for zero-config operation.
 * @returns {{ target: string, minify: boolean, sourcemap: boolean, bundle: boolean, obfuscate: boolean|string }}
 */
function getJsPipelineOptions() {
  const configPath = path.join(process.cwd(), 'odac.json')
  const defaults = {
    target: 'es2020',
    minify: true,
    sourcemap: false,
    bundle: true,
    obfuscate: false
  }

  try {
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      if (config.js && typeof config.js === 'object') {
        return {...defaults, ...config.js}
      }
    }
  } catch {
    // Config read failure is non-fatal; use defaults
  }

  return defaults
}

/**
 * Resolves esbuild mangle/obfuscation options based on the obfuscate config level.
 * Why: Provides lightweight code obfuscation without external dependencies by leveraging
 * esbuild's built-in property mangling and identifier minification capabilities.
 *
 * Levels:
 * - false (default): No obfuscation, only standard minification.
 * - true / "low": Mangles properties starting with _ (private-by-convention).
 * - "medium": Mangles _ properties + top-level names + applies aggressive mangling.
 * - "high": Maximum obfuscation — mangles all properties matching common patterns,
 *           drops console/debugger, and rewrites identifiers aggressively.
 *
 * @param {boolean|string} level Obfuscation level
 * @returns {object} esbuild-compatible options to spread into the build config
 */
function getObfuscationOptions(level) {
  if (!level) return {}

  const normalized = level === true ? 'low' : String(level).toLowerCase()

  if (normalized === 'low') {
    return {
      mangleProps: /^_/
    }
  }

  if (normalized === 'medium') {
    return {
      mangleProps: /^_/,
      drop: ['debugger'],
      pure: ['console.debug', 'console.trace']
    }
  }

  if (normalized === 'high') {
    return {
      mangleProps: /^[_$]/,
      drop: ['debugger', 'console'],
      legalComments: 'none',
      keepNames: false
    }
  }

  return {}
}

/**
 * Builds JS/TS entry points using esbuild.
 * Why: Provides TypeScript transpilation, bundling, minification, and tree-shaking in a single pass.
 * @param {Array<{ input: string, output: string, name: string }>} configs Entry point configurations
 * @param {{ target: string, minify: boolean, sourcemap: boolean, bundle: boolean }} options Build options
 * @param {boolean} [production=false] Whether to enable production optimizations
 * @returns {Promise<boolean>} True if all builds succeeded
 */
async function buildJs(configs, options, production = false) {
  if (configs.length === 0) return true

  const esbuild = require('esbuild')
  const obfuscation = production ? getObfuscationOptions(options.obfuscate) : {}
  let hasError = false

  const buildPromises = configs.map(async ({input, output, name}) => {
    try {
      await esbuild.build({
        entryPoints: [input],
        outfile: output,
        bundle: options.bundle,
        minify: production ? true : options.minify,
        sourcemap: options.sourcemap,
        target: options.target,
        platform: 'browser',
        format: 'iife',
        treeShaking: true,
        legalComments: 'none',
        logLevel: 'warning',
        ...obfuscation
      })
    } catch (err) {
      console.error(`❌ \x1b[31m[ODAC Script Error]\x1b[0m Build failed for ${name}:`, err.message)
      hasError = true
    }
  })

  await Promise.all(buildPromises)
  return !hasError
}

/**
 * Starts esbuild watch contexts for JS/TS entry points.
 * Why: Provides instant rebuilds during development, matching the Tailwind CSS watcher pattern.
 * @param {Array<{ input: string, output: string, name: string }>} configs Entry point configurations
 * @param {{ target: string, minify: boolean, sourcemap: boolean, bundle: boolean }} options Build options
 * @returns {Promise<Array<{ dispose: Function }>>} Array of esbuild watch contexts for cleanup
 */
async function watchJs(configs, options) {
  if (configs.length === 0) return []

  const esbuild = require('esbuild')
  const contexts = []

  for (const {input, output, name} of configs) {
    try {
      const ctx = await esbuild.context({
        entryPoints: [input],
        outfile: output,
        bundle: options.bundle,
        minify: false,
        sourcemap: true,
        target: options.target,
        platform: 'browser',
        format: 'iife',
        treeShaking: false,
        legalComments: 'none',
        logLevel: 'warning',
        plugins: [scriptFailures(BuildFailures.current, name)]
      })

      await ctx.watch()
      contexts.push(ctx)
    } catch (err) {
      console.error(`❌ \x1b[31m[ODAC Script Error]\x1b[0m Watch failed for ${name}:`, err.message)
    }
  }

  return contexts
}

/**
 * Manages the AI Agent skills synchronization.
 * @param {string} targetDir The directory to sync skills into.
 */
async function manageSkills(targetDir = process.cwd()) {
  const aiSourceDir = path.resolve(__dirname, '../docs/ai')

  if (!fs.existsSync(aiSourceDir)) {
    console.error('❌ AI components not found in framework.')
    return
  }

  const options = [
    'Antigravity / Cascade (.agent/skills)',
    'Claude / Projects (.claude/skills)',
    'Continue (.continue/skills)',
    'Cursor (.cursor/skills)',
    'Kilo Code (.kilocode/skills)',
    'Kiro CLI (.kiro/skills)',
    'Qwen Code (.qwen/skills)',
    'Windsurf (.windsurf/skills)',
    'Custom Path',
    'Skip / Cancel'
  ]

  const choiceIndex = await select('\n🤖 \x1b[36mODAC AI Agent Skills Manager\x1b[0m\nSelect your AI Agent / IDE for setup:', options)

  let targetSubDir = ''
  let copySkillsOnly = true

  const SKIP_INDEX = 9
  const CUSTOM_INDEX = 8

  if (choiceIndex === SKIP_INDEX) return // Skip / Cancel

  switch (choiceIndex) {
    case 0:
      targetSubDir = '.agent/skills'
      break
    case 1:
      targetSubDir = '.claude/skills'
      break
    case 2:
      targetSubDir = '.continue/skills'
      break
    case 3:
      targetSubDir = '.cursor/skills'
      break
    case 4:
      targetSubDir = '.kilocode/skills'
      break
    case 5:
      targetSubDir = '.kiro/skills'
      break
    case 6:
      targetSubDir = '.qwen/skills'
      break
    case 7:
      targetSubDir = '.windsurf/skills'
      break
    case CUSTOM_INDEX:
      targetSubDir = await ask('Enter custom path: ')
      copySkillsOnly = false
      break
    default:
      return
  }

  const targetBase = path.resolve(targetDir, targetSubDir)
  const targetPath = copySkillsOnly ? path.join(targetBase, 'odac.js') : targetBase

  try {
    fs.mkdirSync(targetPath, {recursive: true})

    if (copySkillsOnly) {
      const skillsSource = path.join(aiSourceDir, 'skills')
      fs.cpSync(skillsSource, targetPath, {recursive: true})
    } else {
      fs.cpSync(aiSourceDir, targetPath, {recursive: true})
    }

    const finalSubDir = copySkillsOnly ? path.join(targetSubDir, 'odac.js') : targetSubDir
    console.log(`\n✨ AI skills successfully synced to: \x1b[32m${finalSubDir}\x1b[0m`)
    console.log('Your AI Agent now has full knowledge of the ODAC Framework. 🚀')
  } catch (err) {
    console.error('❌ Failed to sync AI skills:', err.message)
  }
}

// Commands that run the up()/down() of migration files.
const MIGRATION_FILE_COMMANDS = new Set(['migrate', 'migrate:rollback'])

/**
 * Prepares the application environment and the migration engine, then executes the requested
 * migration command. Exits with 1 when it fails.
 * Why: Migration files use the same `Odac` as during the automatic migration at startup, but
 * routes, workers and the HTTP server are not needed. Database.init() is not used either: it
 * migrates by itself and starts the write buffer, which would replay the writes a running
 * server has checkpointed.
 * @param {string} cmd - The migration subcommand
 * @param {string[]} cliArgs - CLI arguments (e.g. --db=analytics)
 */
async function runMigration(cmd, cliArgs) {
  const projectDir = process.cwd()
  const configPath = path.join(projectDir, 'odac.json')

  // Config.init() only logs an unreadable file and continues with the defaults, which is not
  // enough to migrate on.
  if (!fs.existsSync(configPath)) {
    console.error('❌ No odac.json found in current directory.')
    process.exit(1)
  }
  let config
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch (err) {
    console.error('❌ Failed to parse odac.json:', err.message)
    process.exit(1)
  }
  if (!config?.database) {
    console.error('❌ No database configuration found in odac.json.')
    process.exit(1)
  }

  global.__dir = projectDir
  let failed = false
  try {
    await require('../src/Odac').prepare({services: MIGRATION_FILE_COMMANDS.has(cmd)})
    await executeMigration(cmd, cliArgs, projectDir)
  } catch (err) {
    failed = true
    // Set before the cleanup: if a close never settles, Node exits with this code.
    process.exitCode = 1
    console.error('❌ Migration error:', err.message)
    if (err.cause) console.error('   Cause:', err.cause.message || err.cause)
  } finally {
    await releaseMigration()
  }
  // A failed migration may have left timers or sockets of its own behind.
  if (failed) process.exit(1)
}

/**
 * Connects to the databases and runs one migration command on them.
 * @param {string} cmd - The migration subcommand
 * @param {string[]} cliArgs - CLI arguments
 * @param {string} projectDir - Absolute path to the project root
 */
async function executeMigration(cmd, cliArgs, projectDir) {
  const connections = buildConnections(Odac.Config.database)
  Odac.Database.connections = connections

  for (const key of Object.keys(connections)) {
    try {
      await connections[key].raw('SELECT 1')
    } catch (e) {
      throw new Error(`Failed to connect to '${key}' database: ${e.message}`, {cause: e})
    }
  }

  // Parse --db flag
  const dbFlag = cliArgs.find(a => a.startsWith('--db='))
  const options = dbFlag ? {db: dbFlag.split('=')[1]} : {}
  // Destructive schema changes (dropping/narrowing columns) are skipped in production unless
  // allowed by this flag or by `migration.allowDestructive` in odac.json.
  if (cliArgs.includes('--allow-destructive')) options.allowDestructive = true

  const Migration = require('../src/Database/Migration')
  Migration.init(projectDir, connections)

  if (cmd === 'migrate') {
    console.log('🔄 Running migrations...\n')
    printMigrationSummary(await Migration.migrate(options))
  } else if (cmd === 'migrate:status') {
    console.log('📋 Migration Status (dry-run):\n')
    printMigrationSummary(await Migration.status(options))
  } else if (cmd === 'migrate:rollback') {
    console.log('⏪ Rolling back last batch...\n')
    printMigrationSummary(await Migration.rollback(options))
  } else if (cmd === 'migrate:snapshot') {
    console.log('📸 Generating schema files from database...\n')
    const result = await Migration.snapshot(options)
    for (const [key, files] of Object.entries(result)) {
      console.log(`  \x1b[36m${key}\x1b[0m: ${files.length} schema file(s) generated`)
      for (const f of files) {
        console.log(`    → ${path.relative(projectDir, f)}`)
      }
    }
    console.log('\n✅ Snapshot complete.')
  }
}

/**
 * Closes what a migration command opened, each on its own so that one failure does not keep
 * the others open.
 */
async function releaseMigration() {
  const {Database, Ipc, Storage} = global.Odac ?? {}
  const closing = Object.values(Database?.connections ?? {}).map(connection => () => connection.destroy())
  if (Ipc?.initialized) closing.push(() => Ipc.close())
  if (Storage?.isReady()) closing.push(() => Storage.close())

  for (const close of closing) {
    try {
      await close()
    } catch (err) {
      console.error('⚠️  Failed to close a resource:', err.message)
    }
  }
}

/**
 * Formats and prints migration operation summary to stdout.
 * @param {object} summary - Migration result per connection
 */
function printMigrationSummary(summary) {
  let totalOps = 0
  let skippedOps = 0

  for (const [key, result] of Object.entries(summary)) {
    console.log(`  \x1b[36m[${key}]\x1b[0m`)

    const allOps = [...(result.schema || []), ...(result.files || []), ...(result.seeds || [])]

    if (allOps.length === 0) {
      console.log('    Nothing to do.')
    }

    for (const op of allOps) {
      if (op.skipped) {
        skippedOps++
        console.log(`    ${formatOp(op)} \x1b[33m(skipped: destructive)\x1b[0m`)
        continue
      }
      totalOps++
      const label = formatOp(op)
      console.log(`    ${label}`)
    }
    console.log('')
  }

  console.log(totalOps > 0 ? `✅ ${totalOps} operation(s) completed.` : '✅ Everything is up to date.')
  if (skippedOps > 0) {
    console.log(`⚠️  ${skippedOps} destructive operation(s) skipped. Back up the data and re-run with --allow-destructive to apply them.`)
  }
}

/**
 * Formats a single migration operation for CLI display.
 * @param {object} op - Operation descriptor
 * @returns {string} Formatted label
 */
function formatOp(op) {
  switch (op.type) {
    case 'create_table':
      return `\x1b[32m+ CREATE TABLE\x1b[0m ${op.table}`
    case 'add_column':
      return `\x1b[32m+ ADD COLUMN\x1b[0m ${op.table}.${op.column}`
    case 'drop_column':
      return `\x1b[31m- DROP COLUMN\x1b[0m ${op.table}.${op.column}`
    case 'alter_column':
      return `\x1b[33m~ ALTER COLUMN\x1b[0m ${op.table}.${op.column}`
    case 'add_index':
      return `\x1b[32m+ ADD INDEX\x1b[0m ${op.table} (${op.index.columns.join(', ')})`
    case 'drop_index':
      return `\x1b[31m- DROP INDEX\x1b[0m ${op.table} (${op.index.columns.join(', ')})`
    case 'pending_file':
      return `\x1b[33m⏳ PENDING\x1b[0m ${op.name}`
    case 'applied_file':
      return `\x1b[32m✓ APPLIED\x1b[0m ${op.name}`
    case 'rolled_back':
      return `\x1b[33m↩ ROLLED BACK\x1b[0m ${op.name}`
    case 'seed_insert':
      return `\x1b[32m+ SEED INSERT\x1b[0m ${op.table} (${op.key})`
    case 'seed_update':
      return `\x1b[33m~ SEED UPDATE\x1b[0m ${op.table} (${op.key})`
    default:
      return `  ${op.type}`
  }
}

async function run() {
  if (command === 'init') {
    const projectName = args[0] || '.'
    const targetDir = path.resolve(process.cwd(), projectName)

    fs.mkdirSync(targetDir, {recursive: true})

    console.log(`🚀 Initializing new Odac project in: ${targetDir}`)
    const templateDir = path.resolve(__dirname, '../template')

    try {
      await copyTemplate(templateDir, targetDir)

      const pkgPath = path.join(targetDir, 'package.json')
      const frameworkPkg = require('../package.json')

      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      pkg.name = projectName === '.' ? path.basename(targetDir) : projectName
      pkg.version = '0.0.1'

      if (!pkg.dependencies) pkg.dependencies = {}
      pkg.dependencies[frameworkPkg.name] = `^${frameworkPkg.version}`

      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))

      console.log('\n📦 Installing dependencies...')
      try {
        execSync('npm install', {
          stdio: 'inherit',
          cwd: targetDir
        })
      } catch (err) {
        console.warn('⚠️  npm install failed. You might need to run it manually.')
        process.exit(1)
      }

      console.log('\n✨ Project initialized successfully!')

      // Interactive AI Skills setup
      if (process.stdout.isTTY) {
        const setupAIIndex = await select('\n🤖 Should we setup AI Agent skills for your IDE?', ['Yes', 'No'])
        if (setupAIIndex === 0) {
          await manageSkills(targetDir)
        } else {
          console.log('\n💡 \x1b[33mTip:\x1b[0m You can always run \x1b[36mnpx odac skills\x1b[0m later.')
        }
      }
    } catch (error) {
      console.error('❌ Error initializing project:', error.message)
    }
  } else if (command === 'dev') {
    // One of the conditions of src/Dev/gate.js: only this command may show error details in the browser.
    process.env.ODAC_DEV = '1'
    if (cluster.isPrimary) {
      const configs = getTailwindConfigs()
      const tails = []
      const names = configs.map(c => c.name).join(', ')

      console.log(`🎨 \x1b[36mODAC Styles:\x1b[0m Watching for changes (${names})`)

      configs.forEach(({input, cssOutput, name}) => {
        const watcher = new StyleWatcher({
          cli: tailwindCli(),
          input,
          output: cssOutput,
          name,
          cwd: process.cwd(),
          report: failures => BuildFailures.current.set(`css:${name}`, failures)
        })
        watcher.start()
        tails.push({kill: () => watcher.stop()})
      })

      const cleanup = () => {
        tails.forEach(t => {
          try {
            t.kill()
          } catch (e) {}
        })
      }
      process.on('SIGINT', cleanup)
      process.on('SIGTERM', cleanup)
      process.on('exit', cleanup)

      // JS/TS Pipeline — esbuild watch mode
      const jsConfigs = getJsConfigs()
      if (jsConfigs.length > 0) {
        const jsOptions = getJsPipelineOptions()
        const jsNames = jsConfigs.map(c => c.name).join(', ')
        console.log(`📦 \x1b[36mODAC Scripts:\x1b[0m Watching for changes (${jsNames})`)

        watchJs(jsConfigs, jsOptions)
          .then(contexts => {
            const jsCleanup = () => {
              contexts.forEach(ctx => {
                try {
                  ctx.dispose()
                } catch {}
              })
            }
            process.on('SIGINT', jsCleanup)
            process.on('SIGTERM', jsCleanup)
            process.on('exit', jsCleanup)
          })
          .catch(err => {
            console.error(`❌ \x1b[31m[ODAC Script Error]\x1b[0m Failed to initialize JS watcher:`, err.message)
          })
      }
    }

    require('../index.js')
  } else if (command === 'build') {
    console.log('🏗️  Building for production...')

    const configs = getTailwindConfigs()
    let hasError = false

    configs.forEach(({input, cssOutput, name, isCustom}) => {
      console.log(`🎨 Compiling ${name} (${isCustom ? 'Custom' : 'Default'}) CSS...`)
      const result = spawnSync(process.execPath, [tailwindCli(), '-i', input, '-o', cssOutput, '--minify'], {
        stdio: 'inherit',
        cwd: process.cwd()
      })
      if (result.error || result.status !== 0) {
        console.error(`❌ Build failed for ${name}:`, result.error?.message ?? `exit code ${result.status}`)
        hasError = true
      }
    })

    if (hasError) {
      process.exit(1)
    } else {
      console.log('✅ All CSS builds completed successfully!')
    }

    // JS/TS Pipeline — production build with minification and tree-shaking
    const jsConfigs = getJsConfigs()
    const jsOptions = getJsPipelineOptions()
    if (!jsOptions.sourcemap) {
      const bundles = jsConfigs.map(({output}) => output)
      await removeDevSourceMaps(process.cwd(), bundles)
    }
    if (jsConfigs.length > 0) {
      const jsNames = jsConfigs.map(c => c.name).join(', ')
      console.log(`📦 Compiling scripts (${jsNames})...`)

      const jsSuccess = await buildJs(jsConfigs, jsOptions, true)
      if (!jsSuccess) {
        process.exit(1)
      } else {
        console.log('✅ All script builds completed successfully!')
      }
    }
  } else if (command === 'start') {
    process.env.NODE_ENV = 'production'
    delete process.env.ODAC_DEV
    require('../index.js')
  } else if (command === 'skills') {
    await manageSkills()
  } else if (command === 'migrate' || command === 'migrate:status' || command === 'migrate:rollback' || command === 'migrate:snapshot') {
    await runMigration(command, args)
  } else if (command === 'lang:sync' || command === 'lang:check' || command === 'lang:prune') {
    process.exitCode = await require('../src/Cli/Lang').run(command, args)
  } else {
    console.log('Usage:')
    console.log('  npx odac init            (Interactive mode)')
    console.log('  npx odac init <project>  (Quick mode)')
    console.log('  npx odac dev             (Development mode)')
    console.log('  npx odac build           (Production build)')
    console.log('  npx odac start           (Start server)')
    console.log('  npx odac skills          (Sync AI Agent skills)')
    console.log('  npx odac migrate         (Run pending migrations; add --allow-destructive to drop/narrow columns in production)')
    console.log('  npx odac migrate:status  (Show pending changes)')
    console.log('  npx odac migrate:rollback (Rollback last batch)')
    console.log('  npx odac migrate:snapshot (Reverse-engineer DB to schema/)')
    console.log('  npx odac lang:sync       (Add the keys used in code to every language file)')
    console.log('  npx odac lang:check      (Report missing, unused and untranslated keys; --strict for CI)')
    console.log('  npx odac lang:prune      (List unused keys; --write removes them, --include-runtime also those used only at runtime)')
  }

  rl.close()
}

run()
