const fsPromises = require('node:fs').promises
const path = require('node:path')

const isInside = (dir, file) => !path.relative(dir, file).startsWith('..')

// Whether the map describes code of view/. Anything unreadable is not ours to delete.
async function isFromViews(root, file) {
  try {
    const {sources, sourceRoot} = JSON.parse(await fsPromises.readFile(file, 'utf8'))
    const base = path.resolve(path.dirname(file), sourceRoot ?? '')
    return sources.some(source => isInside(path.join(root, 'view'), path.resolve(base, source)))
  } catch {
    return false
  }
}

/**
 * Deletes the source maps `odac dev` left in public/assets/js.
 *
 * Why: they hold the complete original source, comments included, and public/ is served as it is.
 * A production build without source maps rewrites the bundles but used to leave the maps beside
 * them for anyone to download. Maps the project put there itself are kept.
 * @param {string} root Project root.
 * @param {string[]} bundles Paths of the bundles being built; their maps are always removed.
 * @returns {Promise<void>}
 */
module.exports = async function removeDevSourceMaps(root, bundles) {
  const dir = path.join(root, 'public/assets/js')
  const names = await fsPromises.readdir(dir).catch(() => [])
  const own = new Set(bundles.map(bundle => `${path.basename(bundle)}.map`))
  await Promise.all(
    names
      .filter(name => name.endsWith('.js.map'))
      .map(async name => {
        const file = path.join(dir, name)
        if (own.has(name) || (await isFromViews(root, file))) await fsPromises.rm(file, {force: true})
      })
  )
}
