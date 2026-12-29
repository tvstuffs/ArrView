import { test, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

// Static client contract (D212): every delete and monitor call in src/ sends the token of its data with sourceHeader(...).
// A call's first argument is read whole, and every string and template literal in it counts as one route alternative, so
// MonitorToggle's conditional URL is one call with two routes. This supplements the behavioural tests in
// source-check.test.jsx, which are the proof of where each token comes from.
const SRC = path.resolve(__dirname, '../../src')

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return walk(full)
    return /\.(jsx?|mjs|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : []
  })
}

// Index just past the string/template literal starting at i.
function skipString(text, i) {
  const quote = text[i]
  i++
  while (i < text.length && text[i] !== quote) {
    if (text[i] === '\\') { i += 2; continue }
    if (quote === '`' && text[i] === '$' && text[i + 1] === '{') { i = skipBalanced(text, i + 1, '{', '}'); continue }
    i++
  }
  return i + 1
}

// Index just past the bracket group opening at i (string-aware).
function skipBalanced(text, i, open, close) {
  let depth = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') { i = skipString(text, i); continue }
    if (c === open) depth++
    else if (c === close && --depth === 0) return i + 1
    i++
  }
  return i
}

// The call's arguments split at top-level commas.
function splitArgs(args) {
  const parts = []
  let start = 0
  let i = 0
  while (i < args.length) {
    const c = args[i]
    if (c === '"' || c === "'" || c === '`') { i = skipString(args, i); continue }
    if (c === '(') { i = skipBalanced(args, i, '(', ')'); continue }
    if (c === '[') { i = skipBalanced(args, i, '[', ']'); continue }
    if (c === '{') { i = skipBalanced(args, i, '{', '}'); continue }
    if (c === ',') { parts.push(args.slice(start, i)); start = i + 1 }
    i++
  }
  parts.push(args.slice(start))
  return parts.map(part => part.trim())
}

// Every string and template literal in an expression, with each ${…} written as :x.
function literals(expression) {
  const found = []
  let i = 0
  while (i < expression.length) {
    const c = expression[i]
    if (c === '"' || c === "'" || c === '`') {
      const end = skipString(expression, i)
      let body = expression.slice(i + 1, end - 1)
      if (c === '`') {
        let out = ''
        for (let j = 0; j < body.length;) {
          if (body[j] === '$' && body[j + 1] === '{') { out += ':x'; j = skipBalanced(body, j + 1, '{', '}'); continue }
          out += body[j]; j++
        }
        body = out
      }
      found.push(body)
      i = end
      continue
    }
    i++
  }
  return found
}

const ROUTES = [
  ['DELETE', /^\/api\/sonarr\/episodefile\/:x$/, 'DELETE /api/sonarr/episodefile/:id'],
  ['PUT', /^\/api\/sonarr\/episode\/monitor$/, 'PUT /api/sonarr/episode/monitor'],
  ['PUT', /^\/api\/sonarr\/series\/:x$/, 'PUT /api/sonarr/series/:id'],
  ['PUT', /^\/api\/sonarr\/series\/:x\/season\/:x$/, 'PUT /api/sonarr/series/:id/season/:season'],
  ['PUT', /^\/api\/sonarr\/series\/:x\/seasons$/, 'PUT /api/sonarr/series/:id/seasons'],
  ['DELETE', /^\/api\/sonarr\/series\/:x$/, 'DELETE /api/sonarr/series/:id'],
  ['DELETE', /^\/api\/radarr\/moviefile\/:x$/, 'DELETE /api/radarr/moviefile/:id'],
  ['DELETE', /^\/api\/radarr\/movie\/:x$/, 'DELETE /api/radarr/movie/:id'],
  ['PUT', /^\/api\/radarr\/movie\/monitor$/, 'PUT /api/radarr/movie/monitor'],
]

function scan(file) {
  const text = fs.readFileSync(file, 'utf8')
  const calls = []
  const re = /\b(?:checkedFetch|apiFetch)\(/g
  let m
  while ((m = re.exec(text))) {
    const open = m.index + m[0].length - 1
    const end = skipBalanced(text, open, '(', ')')
    const [first = '', options = ''] = splitArgs(text.slice(open + 1, end - 1))
    const method = /\bmethod\s*:\s*(['"])(GET|POST|PUT|PATCH|DELETE)\1/.exec(options)?.[2] || 'GET'
    const routes = new Set()
    for (const literal of literals(first)) {
      const route = literal.split('?')[0]
      for (const [routeMethod, pattern, name] of ROUTES) if (routeMethod === method && pattern.test(route)) routes.add(name)
    }
    if (!routes.size) continue
    calls.push({ where: `${path.relative(SRC, file)}:${text.slice(0, m.index).split('\n').length}`, routes: [...routes],
      sendsToken: /\bsourceHeader\(/.test(options) })
  }
  return calls
}

test('every delete and monitor call in src/ sends sourceHeader(...): exactly 10 calls covering the nine routes', () => {
  const calls = walk(SRC).flatMap(scan)
  expect(calls.filter(call => !call.sendsToken).map(call => call.where)).toEqual([])
  expect(calls).toHaveLength(10)
  expect(new Set(calls.flatMap(call => call.routes))).toEqual(new Set(ROUTES.map(([, , name]) => name)))
  const toggle = calls.filter(call => call.where.startsWith(`components${path.sep}MediaControls.jsx`) && call.routes.length === 2)
  expect(toggle).toHaveLength(1)
  expect(toggle[0].routes.sort()).toEqual(['PUT /api/radarr/movie/monitor', 'PUT /api/sonarr/series/:id'])
  // Supplementary only: no "latest" or "current" token variable outside src/source.js.
  const globals = walk(SRC).filter(file => path.basename(file) !== 'source.js').flatMap(file => {
    const text = fs.readFileSync(file, 'utf8')
    return [...text.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g)].map(match => match[1])
      .filter(name => /latest.*source|current.*source/i.test(name)).map(name => `${path.relative(SRC, file)}: ${name}`)
  })
  expect(globals).toEqual([])
  expect(fs.existsSync(path.join(SRC, 'source.js'))).toBe(true)
})
