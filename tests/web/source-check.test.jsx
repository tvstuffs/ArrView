import React, { useState, useCallback } from 'react'
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { ServerEventsProvider, useServerEvents } from '../../src/hooks/lifecycle'
import { LibraryProvider } from '../../src/components/modern/LibraryProvider'
import ShowPage from '../../src/components/modern/ShowPage'
import MoviePage from '../../src/components/modern/MoviePage'
import ShowsTab from '../../src/components/ShowsTab'
import MoviesTab from '../../src/components/MoviesTab'
import { deleteAndUnmonitor, deleteMovieAndUnmonitor } from '../../src/actions'
import { series, episodes, movies, config, stubMedia, resetEnvironment, past } from './modern-helpers'

// D212: the web app keeps each list's X-ArrView-Source token with the data it came with and sends it on every delete and
// monitor call; a changed connection is refused (409 source_changed) and nothing reaches the new one. Two made-up connections,
// A and B, serve the lists; a delete or monitor call is answered by whichever is current when the test releases it.
// src/source.js is loaded only inside the tests that need it (dynamic import), so each test here fails on its own assertions.
// The specifier is a variable so the bundler does not resolve it when it transforms this file (that would fail the whole file
// before src/source.js exists).
const SOURCE_MODULE = '../../src/source.js'
const loadSource = () => import(/* @vite-ignore */ SOURCE_MODULE)
const TOKEN_A = 'fixtureTokenA_0123456789abcdefgh'
const TOKEN_B = 'fixtureTokenB_fedcba9876543210zy'
const MSG = {
  sonarr: "Sonarr's connection changed after this list was loaded, so nothing was changed. Reload and try again.",
  radarr: "Radarr's connection changed after this list was loaded, so nothing was changed. Reload and try again.",
}
const GUARDED = [
  ['DELETE', /^\/api\/sonarr\/episodefile\/\d+$/, 'sonarr'], ['PUT', /^\/api\/sonarr\/episode\/monitor$/, 'sonarr'],
  ['PUT', /^\/api\/sonarr\/series\/\d+$/, 'sonarr'], ['PUT', /^\/api\/sonarr\/series\/\d+\/season\/\d+$/, 'sonarr'],
  ['PUT', /^\/api\/sonarr\/series\/\d+\/seasons$/, 'sonarr'], ['DELETE', /^\/api\/sonarr\/series\/\d+$/, 'sonarr'],
  ['DELETE', /^\/api\/radarr\/moviefile\/\d+$/, 'radarr'], ['DELETE', /^\/api\/radarr\/movie\/\d+$/, 'radarr'],
  ['PUT', /^\/api\/radarr\/movie\/monitor$/, 'radarr'],
]
const guardedService = (url, method) => GUARDED.find(([m, re]) => m === method && re.test(url.split('?')[0]))?.[2] || null

const respond = (data, status = 200, token = null, onRead = null) => ({
  ok: status >= 200 && status < 300, status, json: async () => { onRead?.(); return data },
  headers: { get: name => (token && String(name).toLowerCase() === 'x-arrview-source' ? token : null) },
})
const copy = value => JSON.parse(JSON.stringify(value))

// The two connections. `deferred`: every delete and monitor call waits until the test releases it (no timers).
// `holdIdentity`: the ArrView identity request waits until the test answers it with net.answerIdentity(identity).
const IDENTITY = { capabilities: ['movieDelete', 'sourceCheck', 'auth'], version: '2.0' }
function connections({ A = {}, B = {}, deferred = false, holdIdentity = false } = {}) {
  const conns = { A: { token: TOKEN_A, series, episodes, movies, ...A }, B: { token: TOKEN_B, series, episodes, movies, ...B } }
  const net = { current: 'A', calls: [], pending: [], served: {}, identityWaiting: [] }
  function settle(call) {
    const conn = conns[net.current]
    if (call.source !== null && call.source !== conn.token) {
      call.refused = true
      // Calls from this index on were made after the 409 was answered (a reload must be one of them, not an earlier one).
      call.answeredAt = net.calls.length
      return respond({ error: MSG[call.service], code: 'source_changed' }, 409)
    }
    call.reached = net.current
    return respond({ success: true })
  }
  const fn = vi.fn(async (url, init = {}) => {
    url = String(url)
    const method = init.method || 'GET'
    const call = { url, method, source: new Headers(init.headers || undefined).get('X-ArrView-Source'), body: init.body }
    net.calls.push(call)
    const service = guardedService(url, method)
    if (service) {
      call.service = service
      if (!deferred) return settle(call)
      return new Promise(resolve => net.pending.push({ call, resolve }))
    }
    const conn = conns[net.current]
    const path = url.split('?')[0]
    let data
    if (method === 'GET' && /^\/api\/sonarr\/series\/\d+\/episodes$/.test(path)) data = conn.episodes
    else if (method === 'GET' && path === '/api/sonarr/series') data = conn.series
    else if (method === 'GET' && path === '/api/radarr/movies') data = conn.movies
    if (data) {
      call.from = net.current
      const fresh = copy(data)
      net.served[path] = fresh
      return respond(fresh, 200, conn.token, () => { call.read = true })
    }
    if (url.startsWith('/api/arrview/identify')) {
      const answer = identity => respond(identity, 200, null, () => { call.read = true })
      if (!holdIdentity || net.identity) return answer(net.identity || IDENTITY)
      return new Promise(resolve => net.identityWaiting.push(identity => resolve(answer(identity))))
    }
    if (url.startsWith('/api/sabnzbd/queue')) return respond({ queue: { status: 'Idle', slots: [] } })
    if (url.startsWith('/api/sabnzbd/history')) return respond({ history: { slots: [] } })
    if (url.startsWith('/api/sonarr/queue') || url.startsWith('/api/radarr/queue')) return respond({ page: 1, pageSize: 100, totalRecords: 0, records: [] })
    if (url.includes('/calendar')) return respond([])
    return respond({})
  })
  vi.stubGlobal('fetch', fn)
  net.identityRead = () => net.calls.some(call => call.url.startsWith('/api/arrview/identify') && call.read)
  net.answerIdentity = async identity => {
    net.identity = identity
    await act(async () => { for (const resolve of net.identityWaiting.splice(0)) resolve(identity) })
    await waitFor(() => expect(net.identityRead()).toBe(true))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
  net.release = async index => {
    await act(async () => { const entry = net.pending[index]; entry.released = true; entry.resolve(settle(entry.call)) })
  }
  // Answers a pending call with an ordinary failure (not a source refusal).
  net.fail = async index => {
    await act(async () => {
      const entry = net.pending[index]
      entry.released = true
      entry.call.failed = true
      entry.resolve(respond({ error: 'Fixture failure' }, 500))
    })
  }
  return net
}

// Waits for a multi-step action to end. A step the test did not release itself (for example a monitor step a correct client
// would never send) is answered by whichever connection is current, so a wrong client fails on the assertions that follow
// instead of hanging and leaving React's act() scope open for the next test.
async function finish(net, run) {
  let done = false
  run.then(() => { done = true }, () => { done = true })
  for (let round = 0; round < 50 && !done; round++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    for (let index = 0; index < net.pending.length; index++) if (!net.pending[index].released) await net.release(index)
  }
  expect(done).toBe(true)
  await act(async () => { await run })
}

const key = call => `${call.method} ${call.url.split('?')[0]}`
const guarded = net => net.calls.filter(call => call.service)
const reloads = { sonarr: /^\/api\/sonarr\/series(\/\d+\/episodes)?$/, radarr: /^\/api\/radarr\/movies$/ }

// Server events: one fake stream; emit() delivers a data-less event, as a Sonarr or Radarr change does.
let streams = []
class FakeSource { constructor() { this.listeners = {}; streams.push(this) } addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) } close() {} }
async function emit(type) {
  await act(async () => { for (const stream of streams) for (const fn of stream.listeners[type] || []) fn({ data: '{}' }) })
}

// The shell's part: toasts kept above the page, so a toast outlives the page, card or sheet that raised it.
function Host({ children }) {
  const [list, setList] = useState([])
  const onToast = useCallback((message, type = 'info') => setList(prev => [...prev, { message, type }]), [])
  return <ServerEventsProvider>
    <LibraryProvider>{children(onToast)}</LibraryProvider>
    <div className="toast-container">{list.map((t, i) => <div key={i} className={`toast toast-${t.type}`}>{t.message}</div>)}</div>
  </ServerEventsProvider>
}
const toasts = () => [...document.querySelectorAll('.toast')].map(t => ({ text: t.textContent, error: t.classList.contains('toast-error') }))
const successToasts = () => toasts().filter(t => !t.error)

const modernShow = () => render(<Host>{onToast => <ShowPage id="1" phone={false} onToast={onToast} config={config} />}</Host>)
const modernMovie = (id = '11') => render(<Host>{onToast => <MoviePage id={id} phone={false} onToast={onToast} config={config} />}</Host>)
const classicShows = () => render(<Host>{onToast => <ShowsTab onToast={onToast} sonarrUrl="http://sonarr.invalid" onUpcoming={() => {}} />}</Host>)
const classicMovies = () => render(<Host>{onToast => <MoviesTab onToast={onToast} />}</Host>)

const button = name => screen.getByRole('button', { name })
async function press(element) {
  await waitFor(() => expect(element).not.toBeDisabled())
  fireEvent.click(element)
}
async function confirm(label) { fireEvent.click(await screen.findByRole('button', { name: label })) }
async function sheetClosed() { await waitFor(() => expect(document.querySelector('.confirm-sheet')).toBeNull()) }
async function openClassicSeason(sn = 2) {
  fireEvent.click(await screen.findByRole('button', { name: 'Episodes for Alpha Show' }))
  fireEvent.click(await screen.findByRole('button', { name: `Season ${sn}` }))
}

// After a refused action: nothing reached B, each step at most once, and the affected list was read again after the 409.
async function expectRefusedAndReloaded(net, service) {
  expect(net.calls.filter(call => call.reached === 'B')).toEqual([])
  const steps = guarded(net).map(call => `${call.method} ${call.url}`)
  expect(new Set(steps).size).toBe(steps.length)
  const refused = guarded(net).filter(call => call.refused)
  expect(refused.length).toBeGreaterThan(0)
  await waitFor(() => expect(net.calls.slice(refused[0].answeredAt).some(call => call.method === 'GET' && reloads[service].test(call.url.split('?')[0]))).toBe(true))
}

let restoreMedia
beforeEach(() => {
  resetEnvironment()
  restoreMedia = stubMedia({ phone: false, hover: true })
  streams = []
  vi.stubGlobal('EventSource', FakeSource)
  window.location.hash = ''
})
afterEach(() => { restoreMedia(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.location.hash = '' })

// ── Criterion 30: src/source.js ──────────────────────────────────────────────────────────────────────────────────────────

test('source.js: readSource takes a well-formed header only, and tolerates a response without headers', async () => {
  const { readSource, SOURCE_HEADER } = await loadSource()
  expect(SOURCE_HEADER).toBe('X-ArrView-Source')
  const withHeader = value => ({ headers: { get: name => (name === 'X-ArrView-Source' ? value : null) } })
  expect(readSource(withHeader(TOKEN_A))).toBe(TOKEN_A)
  expect(readSource(withHeader('a'.repeat(16)))).toBe('a'.repeat(16))
  expect(readSource(withHeader('a'.repeat(64)))).toBe('a'.repeat(64))
  expect(readSource(withHeader('a b'))).toBeNull()
  expect(readSource(withHeader('a'.repeat(15)))).toBeNull()
  expect(readSource(withHeader('a'.repeat(65)))).toBeNull()
  expect(readSource(withHeader(null))).toBeNull()
  expect(readSource({ ok: true, status: 200, json: async () => [] })).toBeNull()
  expect(readSource(undefined)).toBeNull()
})

test('source.js: tagSource keeps the token with each item through a spread, out of JSON; sourceHeader', async () => {
  const { tagSource, sourceOf, sourceHeader } = await loadSource()
  const items = [{ id: 1 }, { id: 2 }]
  expect(tagSource(items, TOKEN_A)).toBe(items)
  expect(sourceOf(items[0])).toBe(TOKEN_A)
  expect(sourceOf({ ...items[1], monitored: false })).toBe(TOKEN_A)
  expect(JSON.stringify(items)).toBe('[{"id":1},{"id":2}]')
  expect(sourceOf({ id: 3 })).toBeNull()
  expect(sourceOf(null)).toBeNull()
  const untagged = [{ id: 4 }]
  tagSource(untagged, null)
  expect(sourceOf(untagged[0])).toBeNull()
  expect(tagSource({ not: 'a list' }, TOKEN_A)).toEqual({ not: 'a list' })
  expect(sourceHeader(TOKEN_A)).toEqual({ 'X-ArrView-Source': TOKEN_A })
  expect(sourceHeader(null)).toEqual({})
  expect(sourceHeader(undefined)).toEqual({})
})

test('source.js: commonSource returns the shared token, null without one, and throws on mixed tokens without announcing', async () => {
  const { tagSource, commonSource, onSourceChanged, SOURCE_CHANGED, sourceChangedMessage } = await loadSource()
  expect(SOURCE_CHANGED).toBe('source_changed')
  expect(sourceChangedMessage('sonarr')).toBe(MSG.sonarr)
  expect(sourceChangedMessage('radarr')).toBe(MSG.radarr)
  const listener = vi.fn()
  const stop = onSourceChanged(listener)
  try {
    const same = tagSource([{ id: 1 }, { id: 2 }], TOKEN_A)
    expect(commonSource(same, 'sonarr')).toBe(TOKEN_A)
    expect(commonSource([{ id: 1 }], 'sonarr')).toBeNull()
    const mixed = [...tagSource([{ id: 1 }], TOKEN_A), ...tagSource([{ id: 2 }], TOKEN_B)]
    let error
    try { commonSource(mixed, 'sonarr') } catch (e) { error = e }
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe(MSG.sonarr)
    expect(error.code).toBe('source_changed')
    expect(listener).not.toHaveBeenCalled()
  } finally { stop() }
})

// ── Criterion 32: every control sends the token of its data ──────────────────────────────────────────────────────────

test('Modern show page: episode delete, season delete, monitor, season, all seasons, latest season and remove send the list token', async () => {
  const net = connections()
  const { container } = modernShow()
  fireEvent.click(await screen.findByRole('button', { name: 'Delete and unmonitor Return' }))
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/3', 'PUT /api/sonarr/episode/monitor']))
  await sheetClosed()
  await press(button('Delete downloaded files in Season 2'))
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(guarded(net)).toHaveLength(4))
  await sheetClosed()
  await press(button('Monitored: Alpha Show'))
  await waitFor(() => expect(guarded(net).map(key)).toContain('PUT /api/sonarr/series/1'))
  await press(container.querySelector('.season-monitor'))
  await waitFor(() => expect(guarded(net).map(key)).toContain('PUT /api/sonarr/series/1/season/2'))
  await press(container.querySelector('.seasons-monitor'))
  await waitFor(() => expect(guarded(net).filter(call => key(call) === 'PUT /api/sonarr/series/1/seasons')).toHaveLength(1))
  await press(container.querySelector('.seasons-latest'))
  await waitFor(() => expect(guarded(net).filter(call => key(call) === 'PUT /api/sonarr/series/1/seasons')).toHaveLength(2))
  expect(JSON.parse(guarded(net).at(-1).body)).toMatchObject({ fromSeason: 2 })
  await press(button('Remove Alpha Show from Sonarr'))
  await confirm('Delete and Remove from Sonarr')
  await waitFor(() => expect(guarded(net).map(key)).toContain('DELETE /api/sonarr/series/1'))
  expect(new Set(guarded(net).map(key))).toEqual(new Set(['DELETE /api/sonarr/episodefile/3', 'PUT /api/sonarr/episode/monitor',
    'PUT /api/sonarr/series/1', 'PUT /api/sonarr/series/1/season/2', 'PUT /api/sonarr/series/1/seasons', 'DELETE /api/sonarr/series/1']))
  expect(guarded(net).map(call => call.source)).toEqual(guarded(net).map(() => TOKEN_A))
})

test('Modern movie page: Delete and Unmonitor, Delete and Remove and the monitor toggle send the list token', async () => {
  const net = connections()
  modernMovie()
  await press(await screen.findByRole('button', { name: /Delete…/ }))
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(guarded(net).map(key)).toEqual(['DELETE /api/radarr/moviefile/5', 'PUT /api/radarr/movie/monitor']))
  await sheetClosed()
  await press(button(/Delete…/))
  await confirm('Delete and Remove from Radarr')
  await waitFor(() => expect(guarded(net).map(key)).toContain('DELETE /api/radarr/movie/11'))
  await press(button('Monitored: Movie One'))
  await waitFor(() => expect(guarded(net)).toHaveLength(4))
  expect(guarded(net).map(call => call.source)).toEqual([TOKEN_A, TOKEN_A, TOKEN_A, TOKEN_A])
})

test('Classic: the episode delete, the show monitor toggle and the movie Delete and Unmonitor send the list token', async () => {
  const net = connections()
  const shows = classicShows()
  await openClassicSeason(2)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete and unmonitor Return' }))
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/3', 'PUT /api/sonarr/episode/monitor']))
  await sheetClosed()
  await press(button('Monitored: Alpha Show'))
  await waitFor(() => expect(guarded(net).map(key)).toContain('PUT /api/sonarr/series/1'))
  shows.unmount()
  classicMovies()
  await press(await screen.findByRole('button', { name: 'Delete Movie One' }))
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(guarded(net)).toHaveLength(5))
  expect(guarded(net).slice(3).map(key)).toEqual(['DELETE /api/radarr/moviefile/5', 'PUT /api/radarr/movie/monitor'])
  expect(guarded(net).map(call => call.source)).toEqual([TOKEN_A, TOKEN_A, TOKEN_A, TOKEN_A, TOKEN_A])
})

// ── Criterion 33: the connection changes before the press ────────────────────────────────────────────────────────────

test('Modern episode delete after the connection changed: refused, message shown, list reloaded, nothing reaches B', async () => {
  const net = connections()
  modernShow()
  fireEvent.click(await screen.findByRole('button', { name: 'Delete and unmonitor Return' }))
  net.current = 'B'
  await confirm('Delete and Unmonitor')
  expect(await screen.findByRole('alert')).toHaveTextContent(MSG.sonarr)
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.sonarr}`, error: true }))
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/3'])
  expect(guarded(net)[0].source).toBe(TOKEN_A)
  expect(successToasts()).toEqual([])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Classic episode delete after the connection changed: refused, message shown, list reloaded, nothing reaches B', async () => {
  const net = connections()
  classicShows()
  await openClassicSeason(2)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete and unmonitor Return' }))
  net.current = 'B'
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.sonarr}`, error: true }))
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/3'])
  expect(guarded(net)[0].source).toBe(TOKEN_A)
  expect(successToasts()).toEqual([])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Modern movie Delete and Unmonitor after the connection changed: the file delete is refused and the monitor step not sent', async () => {
  const net = connections()
  modernMovie()
  await press(await screen.findByRole('button', { name: /Delete…/ }))
  net.current = 'B'
  await confirm('Delete and Unmonitor')
  expect(await screen.findByRole('alert')).toHaveTextContent(MSG.radarr)
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.radarr}`, error: true }))
  expect(guarded(net).map(key)).toEqual(['DELETE /api/radarr/moviefile/5'])
  expect(successToasts()).toEqual([])
  await expectRefusedAndReloaded(net, 'radarr')
})

test('Modern remove show after the connection changed: refused, no navigation, list reloaded', async () => {
  const net = connections()
  window.location.hash = '#/shows/1'
  modernShow()
  await press(await screen.findByRole('button', { name: 'Remove Alpha Show from Sonarr' }))
  net.current = 'B'
  await confirm('Delete and Remove from Sonarr')
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Remove failed: ${MSG.sonarr}`, error: true }))
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/series/1'])
  expect(window.location.hash).toBe('#/shows/1')
  expect(successToasts()).toEqual([])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Modern show monitor toggle after the connection changed: refused with the message, list reloaded', async () => {
  const net = connections()
  modernShow()
  const toggle = await screen.findByRole('button', { name: 'Monitored: Alpha Show' })
  net.current = 'B'
  await press(toggle)
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Monitoring failed: ${MSG.sonarr}`, error: true }))
  expect(guarded(net).map(key)).toEqual(['PUT /api/sonarr/series/1'])
  expect(successToasts()).toEqual([])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Modern: a background refresh does not re-label the open episode sheet', async () => {
  const net = connections()
  modernShow()
  fireEvent.click(await screen.findByRole('button', { name: 'Delete and unmonitor Return' }))
  await screen.findByRole('button', { name: 'Delete and Unmonitor' })
  net.current = 'B'
  const before = net.calls.length
  await emit('sonarr')
  await waitFor(() => expect(net.calls.slice(before).some(call => call.from === 'B' && /\/episodes$/.test(call.url))).toBe(true))
  await confirm('Delete and Unmonitor')
  expect(await screen.findByRole('alert')).toHaveTextContent(MSG.sonarr)
  expect(guarded(net).map(call => [key(call), call.source, Boolean(call.refused)])).toEqual([['DELETE /api/sonarr/episodefile/3', TOKEN_A, true]])
  expect(net.calls.filter(call => call.reached === 'B')).toEqual([])
})

test('mixed tokens: deleteAndUnmonitor refuses before any request and announces once, which reloads the lists', async () => {
  const net = connections({ B: { episodes: episodes.map(ep => ({ ...ep })) } })
  const { onSourceChanged } = await loadSource()
  const listener = vi.fn()
  const stop = onSourceChanged(listener)
  const reloadsSeen = vi.fn()
  function Listener() { useServerEvents('sonarr', reloadsSeen); return null }
  try {
    render(<Host>{onToast => <><Listener /><ShowPage id="1" phone={false} onToast={onToast} config={config} /></>}</Host>)
    await screen.findByRole('button', { name: 'Delete and unmonitor Return' })
    const fromA = net.served['/api/sonarr/series/1/episodes'].find(ep => ep.id === 101)
    net.current = 'B'
    await emit('sonarr')
    await waitFor(() => expect(net.calls.some(call => call.from === 'B' && /\/episodes$/.test(call.url))).toBe(true))
    const fromB = net.served['/api/sonarr/series/1/episodes'].find(ep => ep.id === 102)
    reloadsSeen.mockClear()
    const fetchesBefore = net.calls.length
    let error
    await act(async () => { try { await deleteAndUnmonitor([fromA, fromB]) } catch (e) { error = e } })
    expect(error?.message).toBe(MSG.sonarr)
    expect(error?.code).toBe('source_changed')
    expect(guarded(net)).toEqual([])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(reloadsSeen).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(net.calls.slice(fetchesBefore).some(call => call.method === 'GET' && reloads.sonarr.test(call.url.split('?')[0]))).toBe(true))
  } finally { stop() }
})

// ── Criterion 33a: the reload removes the item and unmounts the sheet; the message stays visible ─────────────────────────

test('Modern remove show, B lacks the show: Not found, and the Remove failed toast stays', async () => {
  const net = connections({ B: { series: series.filter(s => s.id !== 1) } })
  window.location.hash = '#/shows/1'
  modernShow()
  await press(await screen.findByRole('button', { name: 'Remove Alpha Show from Sonarr' }))
  net.current = 'B'
  await confirm('Delete and Remove from Sonarr')
  expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument()
  expect(toasts()).toContainEqual({ text: `Remove failed: ${MSG.sonarr}`, error: true })
  expect(successToasts()).toEqual([])
  expect(window.location.hash).toBe('#/shows/1')
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/series/1'])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Modern season delete, B has no shows at all: Not found, and the Delete failed toast stays', async () => {
  const net = connections({ B: { series: [] } })
  modernShow()
  await press(await screen.findByRole('button', { name: 'Delete downloaded files in Season 2' }))
  net.current = 'B'
  await confirm('Delete and Unmonitor')
  expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument()
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.sonarr}`, error: true }))
  expect(successToasts()).toEqual([])
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/3'])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Modern movie Delete and Unmonitor, B lacks the movie: Not found, and the Delete failed toast stays', async () => {
  const net = connections({ B: { movies: movies.filter(m => m.id !== 11) } })
  modernMovie()
  await press(await screen.findByRole('button', { name: /Delete…/ }))
  net.current = 'B'
  await confirm('Delete and Unmonitor')
  expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument()
  expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.radarr}`, error: true })
  expect(successToasts()).toEqual([])
  expect(guarded(net).map(key)).toEqual(['DELETE /api/radarr/moviefile/5'])
  await expectRefusedAndReloaded(net, 'radarr')
})

test('Modern movie Delete and Remove, B lacks the movie: Not found, no navigation, and the Remove failed toast stays', async () => {
  const net = connections({ B: { movies: movies.filter(m => m.id !== 11) } })
  window.location.hash = '#/movies/11'
  modernMovie()
  await press(await screen.findByRole('button', { name: /Delete…/ }))
  net.current = 'B'
  await confirm('Delete and Remove from Radarr')
  expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument()
  expect(toasts()).toContainEqual({ text: `Remove failed: ${MSG.radarr}`, error: true })
  expect(successToasts()).toEqual([])
  expect(window.location.hash).toBe('#/movies/11')
  expect(guarded(net).map(key)).toEqual(['DELETE /api/radarr/movie/11'])
  await expectRefusedAndReloaded(net, 'radarr')
})

test('Classic remove show, B lacks the show: the card leaves, and the Remove failed toast stays', async () => {
  const net = connections({ B: { series: series.filter(s => s.id !== 1) } })
  classicShows()
  await press(await screen.findByRole('button', { name: 'Remove Alpha Show from Sonarr' }))
  net.current = 'B'
  await confirm('Remove from Sonarr — Keep Files')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Episodes for Alpha Show' })).toBeNull())
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Remove failed: ${MSG.sonarr}`, error: true }))
  expect(successToasts()).toEqual([])
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/series/1'])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Classic season delete, B lacks the show: the card leaves, and the Delete failed toast stays', async () => {
  const net = connections({ B: { series: series.filter(s => s.id !== 1) } })
  classicShows()
  fireEvent.click(await screen.findByRole('button', { name: 'Episodes for Alpha Show' }))
  await press(await screen.findByRole('button', { name: 'Delete downloaded files in Season 2' }))
  net.current = 'B'
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Episodes for Alpha Show' })).toBeNull())
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.sonarr}`, error: true }))
  expect(successToasts()).toEqual([])
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/3'])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('Classic movie Delete and Unmonitor and Delete and Remove, B lacks the movie: the row leaves, and the toasts stay', async () => {
  const net = connections({ B: { movies: movies.filter(m => m.id !== 11) } })
  const first = classicMovies()
  await press(await screen.findByRole('button', { name: 'Delete Movie One' }))
  net.current = 'B'
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete Movie One' })).toBeNull())
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.radarr}`, error: true }))
  expect(guarded(net).map(key)).toEqual(['DELETE /api/radarr/moviefile/5'])
  await expectRefusedAndReloaded(net, 'radarr')
  first.unmount()

  net.current = 'A'
  net.calls.length = 0
  classicMovies()
  await press(await screen.findByRole('button', { name: 'Delete Movie One' }))
  net.current = 'B'
  await confirm('Delete and Remove from Radarr')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete Movie One' })).toBeNull())
  await waitFor(() => expect(toasts()).toContainEqual({ text: `Remove failed: ${MSG.radarr}`, error: true }))
  expect(successToasts()).toEqual([])
  expect(guarded(net).map(key)).toEqual(['DELETE /api/radarr/movie/11'])
  await expectRefusedAndReloaded(net, 'radarr')
})

// ── Criterion 33b: the connection changes during a multi-step action (controlled answers, no timers) ────────────────────

const threeEpisodes = [1, 2, 3].map(n => ({ id: 400 + n, seasonNumber: 1, episodeNumber: n, title: `Fixture Episode ${n}`, hasFile: true,
  episodeFileId: 40 + n, monitored: true, airDateUtc: past(30 - n) }))

async function switchToB(net, service) {
  net.current = 'B'
  const before = net.calls.length
  await emit(service)
  await waitFor(() => expect(net.calls.slice(before).some(call => call.from === 'B')).toBe(true))
}

test('(a) season delete: two deletes accepted by A, the third refused after the switch; the monitor step is not sent', async () => {
  const net = connections({ A: { episodes: threeEpisodes }, B: { episodes: threeEpisodes }, deferred: true })
  modernShow()
  await screen.findByText('Fixture Episode 3')
  const loaded = net.served['/api/sonarr/series/1/episodes']
  let error
  const run = deleteAndUnmonitor(loaded).catch(e => { error = e })
  await waitFor(() => expect(net.pending).toHaveLength(3))
  await net.release(0)
  await net.release(1)
  await switchToB(net, 'sonarr')
  await net.release(2)
  await finish(net, run)
  expect(error?.message).toBe(`${MSG.sonarr} 2 of 3 files were deleted before the change; the unmonitor step was not sent.`)
  expect(error?.code).toBe('source_changed')
  expect(error?.status).toBe(409)
  expect(guarded(net).map(call => [key(call), call.source])).toEqual([
    ['DELETE /api/sonarr/episodefile/41', TOKEN_A], ['DELETE /api/sonarr/episodefile/42', TOKEN_A], ['DELETE /api/sonarr/episodefile/43', TOKEN_A]])
  expect(guarded(net).map(call => call.reached || 'refused')).toEqual(['A', 'A', 'refused'])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('(a) season delete: one delete fails for another reason, one is accepted, one refused: the refusal is reported', async () => {
  const net = connections({ A: { episodes: threeEpisodes }, B: { episodes: threeEpisodes }, deferred: true })
  modernShow()
  await screen.findByText('Fixture Episode 3')
  let error
  const run = deleteAndUnmonitor(net.served['/api/sonarr/series/1/episodes']).catch(e => { error = e })
  await waitFor(() => expect(net.pending).toHaveLength(3))
  await net.fail(0)
  await net.release(1)
  await switchToB(net, 'sonarr')
  await net.release(2)
  await finish(net, run)
  expect(error?.message).toBe(`${MSG.sonarr} 1 of 3 files were deleted before the change; the unmonitor step was not sent.`)
  expect(error?.code).toBe('source_changed')
  expect(error?.status).toBe(409)
  expect(guarded(net).map(call => call.failed ? 'failed' : call.reached || 'refused')).toEqual(['failed', 'A', 'refused'])
  expect(guarded(net).map(key)).not.toContain('PUT /api/sonarr/episode/monitor')
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('(a) through the Modern season control: the partial-progress message reaches the toast, and no success toast', async () => {
  const net = connections({ A: { episodes: threeEpisodes }, B: { episodes: threeEpisodes }, deferred: true })
  modernShow()
  await screen.findByText('Fixture Episode 3')
  await press(await screen.findByRole('button', { name: 'Delete downloaded files in Season 1' }))
  await confirm('Delete and Unmonitor')
  await waitFor(() => expect(net.pending).toHaveLength(3))
  await net.release(0)
  await net.release(1)
  await switchToB(net, 'sonarr')
  await net.release(2)
  const text = `Delete failed: ${MSG.sonarr} 2 of 3 files were deleted before the change; the unmonitor step was not sent.`
  await waitFor(() => expect(toasts()).toContainEqual({ text, error: true }))
  expect(successToasts()).toEqual([])
  expect(guarded(net).map(call => call.reached || 'refused')).toEqual(['A', 'A', 'refused'])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('(b) episode deletes accepted by A, then the monitor step refused: the message reports only what happened', async () => {
  const two = [{ ...threeEpisodes[0] }, { ...threeEpisodes[1], monitored: false }]
  const net = connections({ A: { episodes: two }, B: { episodes: two }, deferred: true })
  modernShow()
  await screen.findByText('Fixture Episode 2')
  const loaded = net.served['/api/sonarr/series/1/episodes']
  let error
  const run = deleteAndUnmonitor(loaded).catch(e => { error = e })
  await waitFor(() => expect(net.pending).toHaveLength(2))
  await net.release(0)
  await net.release(1)
  await waitFor(() => expect(net.pending).toHaveLength(3))
  await switchToB(net, 'sonarr')
  await net.release(2)
  await finish(net, run)
  expect(error?.message).toBe(`${MSG.sonarr} 2 of 2 files were deleted; the unmonitor step was refused.`)
  expect(error?.code).toBe('source_changed')
  expect(error?.status).toBe(409)
  expect(guarded(net).map(call => [key(call), call.source])).toEqual([
    ['DELETE /api/sonarr/episodefile/41', TOKEN_A], ['DELETE /api/sonarr/episodefile/42', TOKEN_A], ['PUT /api/sonarr/episode/monitor', TOKEN_A]])
  expect(guarded(net).map(call => call.reached || 'refused')).toEqual(['A', 'A', 'refused'])
  await expectRefusedAndReloaded(net, 'sonarr')
})

test('(b) one episode: the file was deleted, the unmonitor step refused', async () => {
  const one = [{ ...threeEpisodes[0] }]
  const net = connections({ A: { episodes: one }, B: { episodes: one }, deferred: true })
  modernShow()
  await screen.findByText('Fixture Episode 1')
  let error
  const run = deleteAndUnmonitor(net.served['/api/sonarr/series/1/episodes']).catch(e => { error = e })
  await waitFor(() => expect(net.pending).toHaveLength(1))
  await net.release(0)
  await waitFor(() => expect(net.pending).toHaveLength(2))
  await switchToB(net, 'sonarr')
  await net.release(1)
  await finish(net, run)
  expect(error?.message).toBe(`${MSG.sonarr} The file was deleted; the unmonitor step was refused.`)
  expect(error?.code).toBe('source_changed')
  expect(error?.status).toBe(409)
  expect(guarded(net).map(call => call.source)).toEqual([TOKEN_A, TOKEN_A])
  expect(net.calls.filter(call => call.reached === 'B')).toEqual([])
})

for (const monitored of [true, false]) {
  test(`(c) movie file deleted by A, then the monitor step refused (movie ${monitored ? 'monitored' : 'already unmonitored'})`, async () => {
    const list = movies.map(m => (m.id === 11 ? { ...m, monitored } : m))
    const net = connections({ A: { movies: list }, B: { movies: list }, deferred: true })
    modernMovie()
    await screen.findByRole('heading', { name: 'Movie One' })
    const movie = net.served['/api/radarr/movies'].find(m => m.id === 11)
    let error
    const run = deleteMovieAndUnmonitor(movie).catch(e => { error = e })
    await waitFor(() => expect(net.pending).toHaveLength(1))
    await net.release(0)
    await waitFor(() => expect(net.pending).toHaveLength(2))
    await switchToB(net, 'radarr')
    await net.release(1)
    await finish(net, run)
    expect(error?.message).toBe(`${MSG.radarr} The file was deleted; the unmonitor step was refused.`)
    expect(error?.code).toBe('source_changed')
    expect(error?.status).toBe(409)
    expect(guarded(net).map(call => [key(call), call.source])).toEqual([
      ['DELETE /api/radarr/moviefile/5', TOKEN_A], ['PUT /api/radarr/movie/monitor', TOKEN_A]])
    expect(guarded(net).map(call => call.reached || 'refused')).toEqual(['A', 'refused'])
    await expectRefusedAndReloaded(net, 'radarr')
  })
}

test('(d) a fileless movie: only the monitor step is sent, refused, and nothing is claimed deleted', async () => {
  const net = connections()
  modernMovie('12')
  await screen.findByRole('heading', { name: 'Movie Two' })
  const movie = net.served['/api/radarr/movies'].find(m => m.id === 12)
  net.current = 'B'
  let error
  await act(async () => { try { await deleteMovieAndUnmonitor(movie) } catch (e) { error = e } })
  expect(error?.message).toBe(MSG.radarr)
  expect(error?.code).toBe('source_changed')
  expect(error?.status).toBe(409)
  expect(guarded(net).map(call => [key(call), call.source])).toEqual([['PUT /api/radarr/movie/monitor', TOKEN_A]])
  expect(net.calls.filter(call => call.reached === 'B')).toEqual([])
  await expectRefusedAndReloaded(net, 'radarr')
})

// ── Rework 1 (maintainer, 2026-12-29): an open delete or remove sheet acts only on what it showed when it opened ──────────
// R1: every sheet captures at opening the ids, file ids, token(s) and names; its title and text never change and its actions
// use only that capture, whatever re-reads happen. R2: a season sheet whose show and episodes carry different tokens sends
// nothing. R3: after source_changed the sheet keeps its message and offers only Cancel.

// The list polls (episodes 15 s, series 30 s, movies 60 s) are held by the test and run when it ticks them, so a list re-reads
// on its own timer exactly when the test says; every other interval runs as usual.
const POLL_MS = new Set([15000, 30000, 60000])
function holdPolls() {
  const realSet = globalThis.setInterval
  const realClear = globalThis.clearInterval
  const polls = new Map()
  vi.stubGlobal('setInterval', (fn, ms, ...args) => {
    if (!POLL_MS.has(ms)) return realSet(fn, ms, ...args)
    const id = Symbol('poll')
    polls.set(id, { fn, ms })
    return id
  })
  vi.stubGlobal('clearInterval', id => { if (polls.has(id)) polls.delete(id); else realClear(id) })
  return {
    count: ms => [...polls.values()].filter(poll => poll.ms === ms).length,
    async tick(ms) { await act(async () => { for (const poll of [...polls.values()]) if (poll.ms === ms) poll.fn() }) },
  }
}

const LISTS = {
  episodes: { ms: 15000, path: /^\/api\/sonarr\/series\/1\/episodes$/ },
  series: { ms: 30000, path: /^\/api\/sonarr\/series$/ },
  movies: { ms: 60000, path: /^\/api\/radarr\/movies$/ },
}
const readFromB = (net, name, from = 0) => net.calls.slice(from).some(call => call.from === 'B' && call.read && LISTS[name].path.test(call.url.split('?')[0]))

// The named lists re-read on their own, from B: by their poll timers, or by a data-less server event of the service.
async function reread(net, polls, names, how) {
  const before = net.calls.length
  if (how === 'event') await emit(names.includes('movies') ? 'radarr' : 'sonarr')
  else {
    for (const name of names) {
      expect(polls.count(LISTS[name].ms)).toBeGreaterThan(0)
      await polls.tick(LISTS[name].ms)
    }
  }
  for (const name of names) await waitFor(() => expect(readFromB(net, name, before)).toBe(true))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

// B serves the same ids under other names, so a sheet that followed the list would show it.
const renamedB = {
  series: series.map(show => ({ ...show, title: `${show.title} on B` })),
  episodes: episodes.map(ep => ({ ...ep, title: `${ep.title} on B` })),
  movies: movies.map(movie => ({ ...movie, title: `${movie.title} on B` })),
}

const openSheet = () => document.querySelector('.confirm-sheet')
function sheetText() {
  const sheet = openSheet()
  expect(sheet).not.toBeNull()
  return { title: sheet.querySelector('.sheet-header h2').textContent, text: sheet.querySelector('.confirm-body > p').textContent }
}
const actionButtons = () => [...openSheet().querySelectorAll('.confirm-body button')].map(b => b.textContent).filter(label => label !== 'Cancel')
async function pressInSheet(label) {
  const target = await waitFor(() => within(openSheet()).getByRole('button', { name: label }))
  fireEvent.click(target)
}

const SHEETS = [
  { kind: 'episode', service: 'sonarr', action: 'Delete and Unmonitor', lists: ['episodes'], sent: ['DELETE /api/sonarr/episodefile/3'],
    open: { Modern: async () => fireEvent.click(await screen.findByRole('button', { name: 'Delete and unmonitor Return' })),
      Classic: async () => { await openClassicSeason(2); fireEvent.click(await screen.findByRole('button', { name: 'Delete and unmonitor Return' })) } } },
  { kind: 'season', service: 'sonarr', action: 'Delete and Unmonitor', lists: ['episodes', 'series'], sent: ['DELETE /api/sonarr/episodefile/3'],
    open: { Modern: async () => press(await screen.findByRole('button', { name: 'Delete downloaded files in Season 2' })),
      Classic: async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Episodes for Alpha Show' }))
        await press(await screen.findByRole('button', { name: 'Delete downloaded files in Season 2' }))
      } } },
  { kind: 'movie (Delete and Unmonitor)', service: 'radarr', action: 'Delete and Unmonitor', lists: ['movies'], sent: ['DELETE /api/radarr/moviefile/5'],
    open: { Modern: async () => press(await screen.findByRole('button', { name: /Delete…/ })),
      Classic: async () => press(await screen.findByRole('button', { name: 'Delete Movie One' })) } },
  { kind: 'movie (Delete and Remove)', service: 'radarr', action: 'Delete and Remove from Radarr', lists: ['movies'], sent: ['DELETE /api/radarr/movie/11'],
    open: { Modern: async () => press(await screen.findByRole('button', { name: /Delete…/ })),
      Classic: async () => press(await screen.findByRole('button', { name: 'Delete Movie One' })) } },
  { kind: 'remove series (Keep Files)', service: 'sonarr', action: 'Remove from Sonarr — Keep Files', lists: ['series'], sent: ['DELETE /api/sonarr/series/1'],
    open: { Modern: async () => press(await screen.findByRole('button', { name: 'Remove Alpha Show from Sonarr' })),
      Classic: async () => press(await screen.findByRole('button', { name: 'Remove Alpha Show from Sonarr' })) } },
  { kind: 'remove series (Delete and Remove)', service: 'sonarr', action: 'Delete and Remove from Sonarr', lists: ['series'], sent: ['DELETE /api/sonarr/series/1'],
    open: { Modern: async () => press(await screen.findByRole('button', { name: 'Remove Alpha Show from Sonarr' })),
      Classic: async () => press(await screen.findByRole('button', { name: 'Remove Alpha Show from Sonarr' })) } },
]
const mount = (layout, service) => (layout === 'Modern'
  ? (service === 'sonarr' ? modernShow() : modernMovie())
  : (service === 'sonarr' ? classicShows() : classicMovies()))
const reloadedAfter = (net, service, from) => net.calls.slice(from).some(call => call.method === 'GET' && call.read && reloads[service].test(call.url.split('?')[0]))

// After a refusal: the sheet keeps the message, its title and text from the opening, and offers only Cancel; nothing reached B;
// each step was sent once with the opening's token; the list re-read after the refusal has been rendered and changed nothing.
async function expectRefusedSheet(net, { service, sent }, opened, { local = false } = {}) {
  // Settled: the sheet shows a message, or it closed, or a call reached a connection.
  const settled = () => openSheet() === null || Boolean(openSheet().querySelector('[role="alert"]')) || net.calls.some(call => call.reached)
  await waitFor(() => expect(settled()).toBe(true))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(net.calls.filter(call => call.reached === 'B').map(key)).toEqual([])
  expect(openSheet()).not.toBeNull()
  expect(within(openSheet()).getByRole('alert')).toHaveTextContent(MSG[service])
  if (local) {
    expect(guarded(net)).toEqual([])
  } else {
    expect(guarded(net).map(call => [key(call), call.source, Boolean(call.refused)])).toEqual(sent.map(step => [step, TOKEN_A, true]))
    await waitFor(() => expect(reloadedAfter(net, service, guarded(net)[0].answeredAt)).toBe(true))
  }
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(net.calls.filter(call => call.reached === 'B')).toEqual([])
  expect(openSheet()).not.toBeNull()
  expect(sheetText()).toEqual(opened)
  expect(within(openSheet()).getByRole('alert')).toHaveTextContent(MSG[service])
  expect(actionButtons()).toEqual([])
  expect(within(openSheet()).getByRole('button', { name: 'Cancel' })).toBeEnabled()
  expect(successToasts()).toEqual([])
}

for (const sheet of SHEETS) {
  for (const layout of ['Modern', 'Classic']) {
    for (const [variant, how] of [['the same ids under other names', 'timer'], ['the same data', 'event']]) {
      test(`rework 1, ${layout} ${sheet.kind} sheet: the list re-reads by ${how} from B (${variant}); the press is refused, nothing reaches B, the sheet is unchanged and only Cancel is left`, async () => {
        const polls = holdPolls()
        const net = connections(variant === 'the same data' ? {} : { B: renamedB })
        mount(layout, sheet.service)
        // The movie sheet's Delete and Remove depends on the server identity, captured when the sheet opens: let it load first.
        if (sheet.service === 'radarr') {
          await waitFor(() => expect(net.identityRead()).toBe(true))
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
        }
        await sheet.open[layout]()
        await waitFor(() => expect(openSheet()).not.toBeNull())
        if (sheet.service === 'radarr') expect(within(openSheet()).getByRole('button', { name: 'Delete and Remove from Radarr' })).toBeInTheDocument()
        const opened = sheetText()
        net.current = 'B'
        await reread(net, polls, sheet.lists, how)
        expect(sheetText()).toEqual(opened)
        await pressInSheet(sheet.action)
        await expectRefusedSheet(net, sheet, opened)
      })
    }
  }
}

// R2: the season case where only one of the two lists has re-read.
const SEASON = SHEETS.find(sheet => sheet.kind === 'season')
for (const layout of ['Modern', 'Classic']) {
  test(`rework 1, ${layout} season sheet: only the episodes re-read after opening; the press is refused by the server and nothing reaches B`, async () => {
    const polls = holdPolls()
    const net = connections({ B: renamedB })
    mount(layout, 'sonarr')
    await SEASON.open[layout]()
    await waitFor(() => expect(openSheet()).not.toBeNull())
    const opened = sheetText()
    net.current = 'B'
    await reread(net, polls, ['episodes'], 'timer')
    expect(readFromB(net, 'series')).toBe(false)
    await pressInSheet('Delete and Unmonitor')
    await expectRefusedSheet(net, SEASON, opened)
  })

  for (const first of ['episodes', 'series']) {
    test(`rework 1, ${layout} season sheet opened when only the ${first} had re-read: nothing is sent, the message shows and only Cancel is left`, async () => {
      const polls = holdPolls()
      const net = connections({ B: renamedB })
      mount(layout, 'sonarr')
      if (layout === 'Classic') fireEvent.click(await screen.findByRole('button', { name: 'Episodes for Alpha Show' }))
      await screen.findByRole('button', { name: 'Delete downloaded files in Season 2' })
      net.current = 'B'
      await reread(net, polls, [first], 'timer')
      expect(readFromB(net, first === 'episodes' ? 'series' : 'episodes')).toBe(false)
      await press(await screen.findByRole('button', { name: 'Delete downloaded files in Season 2' }))
      await waitFor(() => expect(openSheet()).not.toBeNull())
      const opened = sheetText()
      const before = net.calls.length
      await pressInSheet('Delete and Unmonitor')
      await expectRefusedSheet(net, SEASON, opened, { local: true })
      expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG.sonarr}`, error: true })
      await waitFor(() => expect(reloadedAfter(net, 'sonarr', before)).toBe(true))
    })
  }
}

// Ruling on round 3: the movie sheet captures canRemove with the movie when it opens. Opened before the ArrView identity has
// arrived, it shows neither the 1.08 sentence nor Delete and Remove; the identity arriving afterwards does not change the open
// sheet; Cancel and opening again shows what the identity says.
const MOVIE = SHEETS.find(sheet => sheet.kind === 'movie (Delete and Unmonitor)')
const LEGACY_NOTE = 'Removing movies needs ArrView Server 1.08 or later.'
for (const layout of ['Modern', 'Classic']) {
  for (const [arrives, identity, reopened] of [
    ['with movie removal', IDENTITY, { note: false, actions: ['Delete and Unmonitor', 'Delete and Remove from Radarr'] }],
    ['from a server without movie removal', { version: '1.07' }, { note: true, actions: ['Delete and Unmonitor'] }],
  ]) {
    test(`ruling r3, ${layout} movie sheet opened before the ArrView identity arrives (it then arrives ${arrives}): the open sheet keeps what it opened with; opening again reflects the identity`, async () => {
      const net = connections({ holdIdentity: true })
      mount(layout, 'radarr')
      await MOVIE.open[layout]()
      await waitFor(() => expect(openSheet()).not.toBeNull())
      expect(net.identityRead()).toBe(false)
      const opened = sheetText()
      const openedActions = actionButtons()
      await net.answerIdentity(identity)
      expect(sheetText()).toEqual(opened)
      expect(actionButtons()).toEqual(openedActions)
      expect(opened.text).not.toContain(LEGACY_NOTE)
      expect(openedActions).toEqual(['Delete and Unmonitor'])
      fireEvent.click(within(openSheet()).getByRole('button', { name: 'Cancel' }))
      await sheetClosed()
      await MOVIE.open[layout]()
      await waitFor(() => expect(openSheet()).not.toBeNull())
      expect(sheetText().text.includes(LEGACY_NOTE)).toBe(reopened.note)
      expect(sheetText().text).toContain('“Movie One”')
      expect(actionButtons()).toEqual(reopened.actions)
      expect(guarded(net)).toEqual([])
    })
  }
}

test('rework 1: the sheet with a refused press keeps only Cancel; an ordinary failure keeps its actions for a retry', async () => {
  const { default: ConfirmSheet } = await import('../../src/components/ConfirmSheet')
  const refused = Object.assign(new Error(MSG.sonarr), { code: 'source_changed', status: 409 })
  const first = render(<ConfirmSheet title="Delete?" description="Fixture description" onClose={() => {}}
    actions={[{ label: 'Delete and Unmonitor', run: async () => { throw refused } }, { label: 'Other action', run: async () => {} }]} />)
  fireEvent.click(screen.getByRole('button', { name: 'Delete and Unmonitor' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(MSG.sonarr)
  expect(actionButtons()).toEqual([])
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
  first.unmount()

  render(<ConfirmSheet title="Delete?" description="Fixture description" onClose={() => {}}
    actions={[{ label: 'Delete and Unmonitor', run: async () => { throw new Error('Fixture failure') } }]} />)
  fireEvent.click(screen.getByRole('button', { name: 'Delete and Unmonitor' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Fixture failure')
  expect(actionButtons()).toEqual(['Delete and Unmonitor'])
  expect(screen.getByRole('button', { name: 'Delete and Unmonitor' })).toBeEnabled()
})

test('rework 1: a tagged item is never re-tagged with a newer token', async () => {
  const { tagSource, sourceOf } = await loadSource()
  const item = { id: 1 }
  tagSource([item], TOKEN_A)
  tagSource([item], TOKEN_B)
  expect(sourceOf(item)).toBe(TOKEN_A)
  const fresh = tagSource([{ id: 1 }], TOKEN_B)
  expect(sourceOf(fresh[0])).toBe(TOKEN_B)
})
