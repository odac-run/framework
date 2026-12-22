/**
 * Whether development-only error details may leave the server.
 *
 * Why: `Config.debug` alone is not a production guard. `odac.json` can set it to true and it
 * then stays on under `odac start`, and it defaults to on wherever NODE_ENV is unset. Error
 * details carry source code and file paths, so three independent conditions must hold: the
 * process was started by `odac dev` (which sets ODAC_DEV), NODE_ENV is not production, and
 * debug is on. Nothing under src/Dev but this file is loaded when it answers false.
 * @param {{debug?: boolean}} config
 * @returns {boolean}
 */
module.exports = config => process.env.ODAC_DEV === '1' && process.env.NODE_ENV !== 'production' && config?.debug === true
