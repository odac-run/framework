'use strict'

/**
 * Route path patterns shared by HTTP and WebSocket routing.
 * Why: both routers must read `/@{org}/settings` the same way and pick the same route for a URL
 * whatever order the routes were declared in. Patterns are compiled once into segment checks
 * (no regular expressions, so a literal prefix such as `v1.` or `(` is never read as syntax), and
 * a URL is matched segment by segment in O(segments).
 */

/**
 * Percent-decodes one URL segment for a route parameter (`/user/John%20Doe` → `John Doe`).
 * Why: matching runs on the raw path so an encoded `/` (`%2F`) never splits a segment; the
 * value handed to the handler is decoded once. Malformed escapes are kept as sent.
 * @param {string} segment
 * @returns {string}
 */
function decodeParam(segment) {
  if (!segment.includes('%')) return segment
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * Compiles a route path into the checks match() runs.
 * A segment is a parameter when it ends in `{name}` and holds no other brace; text before the
 * brace is a literal prefix the raw segment must start with (`/@{org}` matches `/@acme`, not
 * `/acme`). Any other segment, a nameless `{}` included, is static and must be equal. A path
 * whose `paramMap` is empty only matches itself, so routers leave it to their exact lookup.
 * @param {string} path Route path, e.g. `/@{org}/{project}/settings`.
 * @returns {{count: number, paramMap: Array<{index: number, name: string, prefix: string}>,
 *   staticChecks: Array<{index: number, value: string}>, rank: number[]}} `count` is the number
 *   of segments; `rank` scores each segment for bySpecificity() (2 static, 1 prefixed, 0 bare).
 */
function compile(path) {
  const segments = path.split('/')
  const paramMap = []
  const staticChecks = []
  const rank = []
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    const open = segment.indexOf('{')
    const close = segment.length - 1
    if (open !== -1 && close > open + 1 && segment.indexOf('}') === close && segment.indexOf('{', open + 1) === -1) {
      const prefix = segment.slice(0, open)
      paramMap.push({index: i, name: segment.slice(open + 1, -1), prefix})
      rank.push(prefix ? 1 : 0)
    } else {
      staticChecks.push({index: i, value: segment})
      rank.push(2)
    }
  }
  return {count: segments.length, paramMap, staticChecks, rank}
}

/**
 * Matches URL segments against a compiled pattern.
 * A parameter never matches an empty value: `/@{org}` refuses `/@`, `/{id}` refuses `//`.
 * @param {ReturnType<typeof compile>} compiled
 * @param {string[]} urlSegments The raw URL path split on `/` (same count as `compiled.count`).
 * @returns {Object<string, string>|null} Decoded params, or null when the URL does not match.
 */
function match(compiled, urlSegments) {
  if (urlSegments.length !== compiled.count) return null
  for (const {index, value} of compiled.staticChecks) {
    if (urlSegments[index] !== value) return null
  }
  for (const {index, prefix} of compiled.paramMap) {
    const segment = urlSegments[index]
    if (segment.length <= prefix.length || !segment.startsWith(prefix)) return null
  }
  const params = {}
  for (const {index, name, prefix} of compiled.paramMap) {
    params[name] = decodeParam(urlSegments[index].slice(prefix.length))
  }
  return params
}

/**
 * Orders compiled patterns of one segment count most specific first: at the first segment where
 * two differ, a static segment beats a prefixed parameter, which beats a bare one. Array#sort is
 * stable, so equally specific patterns keep their declaration order.
 * @param {{rank: number[]}} a
 * @param {{rank: number[]}} b
 * @returns {number}
 */
function bySpecificity(a, b) {
  for (let i = 0; i < a.rank.length; i++) {
    if (a.rank[i] !== b.rank[i]) return b.rank[i] - a.rank[i]
  }
  return 0
}

module.exports = {bySpecificity, compile, decodeParam, match}
