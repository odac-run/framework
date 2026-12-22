/**
 * esbuild plugin that records whether a script compiles.
 *
 * Why a plugin: in watch mode esbuild reports rebuilds only to its `onEnd` hooks. Its own terminal
 * output does not depend on them and stays as it is. The source line esbuild quotes is not passed
 * on: ErrorReport reads the file itself and decides whether it may be shown.
 * @param {import('./BuildFailures.js')} failures
 * @param {string} name Entry file name.
 * @returns {import('esbuild').Plugin}
 */
module.exports = (failures, name) => ({
  name: 'odac-script-failures',
  setup(build) {
    build.onEnd(({errors}) => {
      failures.set(
        `js:${name}`,
        errors.map(({text, location}) => ({
          error: {name: 'Error', message: text},
          // esbuild counts columns from 0.
          context: {kind: 'js', ...(location && {file: location.file, line: location.line, column: location.column + 1})}
        }))
      )
    })
  }
})
