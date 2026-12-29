import React, { useState, useCallback } from 'react'
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { ServerEventsProvider } from '../../src/hooks/lifecycle'
import { LibraryProvider } from '../../src/components/modern/LibraryProvider'
import ShowPage from '../../src/components/modern/ShowPage'
import ShowsTab from '../../src/components/ShowsTab'
import { EpisodeDeleteSheet } from '../../src/components/MediaSheets'
import { useMediaActions } from '../../src/hooks/useMediaActions'
import { deleteAndUnmonitor } from '../../src/actions'
import { tagSource, onSourceChanged } from '../../src/source'
import { series, config, stubMedia, resetEnvironment, past } from './modern-helpers'

// A double episode: two episodes in one file. The delete sends one DELETE per file and unmonitors every episode that shared
// a deleted file; counts in messages count files; the single-episode sheet names the other episode, from what it captured
// when it opened. Job 015's rules stay: one token for every call, nothing sent on mixed tokens. Two made-up connections,
// A and B, serve the lists (the pattern of source-check.test.jsx); a second DELETE of a file already deleted answers 404, as a
// real Sonarr does for a gone file.
const TOKEN_A = 'fixtureTokenA_0123456789abcdefgh'
const TOKEN_B = 'fixtureTokenB_fedcba9876543210zy'
const MSG = "Sonarr's connection changed after this list was loaded, so nothing was changed. Reload and try again."
const ep = (id, number, fileId, title) => ({ id, seriesId: 1, seasonNumber: 1, episodeNumber: number, title, hasFile: true, episodeFileId: fileId,
  monitored: true, airDateUtc: past(40 - number) })
const EPISODES = [
  ep(21, 1, 701, 'Fixture Episode One'),
  ep(22, 2, 702, 'First half of a fixture double episode'),
  ep(23, 3, 702, 'Second half of a fixture double episode'),
  ep(24, 4, 703, 'Fixture Episode Four'),
]
const T22 = EPISODES[1].title, T23 = EPISODES[2].title
const SERIES = [{ ...series[0], seasons: [{ seasonNumber: 1, statistics: { totalEpisodeCount: 4, episodeFileCount: 4, episodeCount: 4 } }] }]
const SHARED = `Delete “${T22}” from disk and unmonitor it in Sonarr. The same file holds “${T23}” (S01E03), so it is unmonitored too. The episodes stay in your library.`
const OWN = 'Delete “Fixture Episode One” from disk and unmonitor it in Sonarr. The episode stays in your library.'
const copy = value => JSON.parse(JSON.stringify(value))

const respond = (data, status = 200, token = null, onRead = null) => ({
  ok: status >= 200 && status < 300, status, json: async () => { onRead?.(); return data },
  headers: { get: name => (token && String(name).toLowerCase() === 'x-arrview-source' ? token : null) },
})

// `net.answer(call)`, when set, answers the guarded calls (a test's own control); otherwise the current connection does.
function connections({ A = {}, B = {} } = {}) {
  const net = { current: 'A', calls: [], deleted: new Set(), answer: null,
    conns: { A: { token: TOKEN_A, series: SERIES, episodes: EPISODES, ...A }, B: { token: TOKEN_B, series: SERIES, episodes: EPISODES, ...B } } }
  const fn = vi.fn(async (url, init = {}) => {
    url = String(url)
    const method = init.method || 'GET'
    const path = url.split('?')[0]
    const call = { url: path, method, source: new Headers(init.headers || undefined).get('X-ArrView-Source'), body: init.body ? JSON.parse(init.body) : undefined }
    net.calls.push(call)
    if ((method === 'DELETE' && /^\/api\/sonarr\/episodefile\/\d+$/.test(path)) || (method === 'PUT' && path === '/api/sonarr/episode/monitor')) {
      call.guarded = true
      if (net.answer) return net.answer(call)
      const conn = net.conns[net.current]
      if (call.source !== null && call.source !== conn.token) { call.refused = true; return respond({ error: MSG, code: 'source_changed' }, 409) }
      call.reached = net.current
      if (method === 'DELETE') {
        if (net.deleted.has(path)) return respond({ error: 'Not found' }, 404)
        net.deleted.add(path)
      }
      return respond({ success: true })
    }
    const conn = net.conns[net.current]
    let data
    if (method === 'GET' && /^\/api\/sonarr\/series\/\d+\/episodes$/.test(path)) data = conn.episodes
    else if (method === 'GET' && path === '/api/sonarr/series') data = conn.series
    if (data) { call.from = net.current; return respond(copy(data), 200, conn.token, () => { call.read = true }) }
    if (path.startsWith('/api/sabnzbd/queue')) return respond({ queue: { status: 'Idle', slots: [] } })
    if (path.startsWith('/api/sabnzbd/history')) return respond({ history: { slots: [] } })
    if (path.startsWith('/api/sonarr/queue') || path.startsWith('/api/radarr/queue')) return respond({ page: 1, pageSize: 100, totalRecords: 0, records: [] })
    if (path.includes('/calendar')) return respond([])
    if (path === '/api/radarr/movies') return respond([])
    return respond({})
  })
  vi.stubGlobal('fetch', fn)
  return net
}
const guarded = net => net.calls.filter(call => call.guarded)
const key = call => `${call.method} ${call.url}`
const tagged = (list, token = TOKEN_A) => tagSource(copy(list), token)

// Server events: one fake stream; emit() delivers a data-less event, as a Sonarr change does.
let streams = []
class FakeSource { constructor() { this.listeners = {}; streams.push(this) } addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) } close() {} }
async function emit(type) {
  await act(async () => { for (const stream of streams) for (const fn of stream.listeners[type] || []) fn({ data: '{}' }) })
}

// The episodes poll (15 s) is held by the test and runs when it ticks it; every other interval runs as usual.
function holdPolls() {
  const realSet = globalThis.setInterval
  const realClear = globalThis.clearInterval
  const polls = new Map()
  vi.stubGlobal('setInterval', (fn, ms, ...args) => {
    if (![15000, 30000, 60000].includes(ms)) return realSet(fn, ms, ...args)
    const id = Symbol('poll')
    polls.set(id, { fn, ms })
    return id
  })
  vi.stubGlobal('clearInterval', id => { if (polls.has(id)) polls.delete(id); else realClear(id) })
  return { async tick(ms) { await act(async () => { for (const poll of [...polls.values()]) if (poll.ms === ms) poll.fn() }) } }
}

// The shell's part: toasts kept above the page.
function Host({ children, library = true }) {
  const [list, setList] = useState([])
  const onToast = useCallback((message, type = 'info') => setList(prev => [...prev, { message, type }]), [])
  return <ServerEventsProvider>
    {library ? <LibraryProvider>{children(onToast)}</LibraryProvider> : children(onToast)}
    <div className="toast-container">{list.map((t, i) => <div key={i} className={`toast toast-${t.type}`}>{t.message}</div>)}</div>
  </ServerEventsProvider>
}
const toasts = () => [...document.querySelectorAll('.toast')].map(t => ({ text: t.textContent, error: t.classList.contains('toast-error') }))

const openSheet = () => document.querySelector('.confirm-sheet')
const sheetText = () => openSheet().querySelector('.confirm-body > p').textContent
const actionButtons = () => [...openSheet().querySelectorAll('.confirm-body button')].map(b => b.textContent).filter(label => label !== 'Cancel')
async function pressInSheet(label) { fireEvent.click(await waitFor(() => within(openSheet()).getByRole('button', { name: label }))) }
async function sheetClosed() { await waitFor(() => expect(openSheet()).toBeNull()) }

const THEMES = {
  Modern: {
    mount: () => render(<Host>{onToast => <ShowPage id="1" phone={false} onToast={onToast} config={config} />}</Host>),
    ready: async () => { await screen.findByRole('heading', { level: 3, name: T22 }) },
  },
  Classic: {
    mount: () => render(<Host>{onToast => <ShowsTab onToast={onToast} sonarrUrl="http://sonarr.invalid" onUpcoming={() => {}} />}</Host>),
    ready: async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Episodes for Alpha Show' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Season 1' }))
      await screen.findByText(T22, { selector: '.ep-title' })
    },
  },
}
async function openEpisodeSheet(title) {
  fireEvent.click(await screen.findByRole('button', { name: `Delete and unmonitor ${title}` }))
  await waitFor(() => expect(openSheet()).not.toBeNull())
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

// ── T-C1: one DELETE per file ────────────────────────────────────────────────────────────────────────────────────────

test('T-C1: deleteAndUnmonitor sends one DELETE per file with the token, and unmonitors every episode of a deleted file', async () => {
  const net = connections()
  const outcome = await deleteAndUnmonitor(tagged(EPISODES)).catch(error => error)
  expect(guarded(net).map(call => [key(call), call.source])).toEqual([
    ['DELETE /api/sonarr/episodefile/701', TOKEN_A], ['DELETE /api/sonarr/episodefile/702', TOKEN_A],
    ['DELETE /api/sonarr/episodefile/703', TOKEN_A], ['PUT /api/sonarr/episode/monitor', TOKEN_A],
  ])
  expect(guarded(net).at(-1).body).toEqual({ episodeIds: [21, 22, 23, 24], monitored: false })
  expect(outcome).toBeUndefined()

  net.calls.length = 0
  net.deleted.clear()
  expect(await deleteAndUnmonitor(tagged(EPISODES.slice(1, 3))).catch(error => error)).toBeUndefined()
  expect(guarded(net).map(call => [key(call), call.source])).toEqual([['DELETE /api/sonarr/episodefile/702', TOKEN_A], ['PUT /api/sonarr/episode/monitor', TOKEN_A]])
  expect(guarded(net).at(-1).body).toEqual({ episodeIds: [22, 23], monitored: false })
})

// ── T-C2: counts in files ─────────────────────────────────────────────────────────────────────────────────────────────

// Each guarded call waits for the test; `settle(path, response)` answers the one waiting for that path.
function controlled(net) {
  const waiting = []
  net.answer = call => new Promise(resolve => waiting.push({ call, resolve }))
  return {
    waiting,
    async settle(path, response) {
      await waitFor(() => expect(waiting.some(entry => entry.call.url === path && !entry.done)).toBe(true))
      const entry = waiting.find(item => item.call.url === path && !item.done)
      entry.done = true
      if (response.status === 409) entry.call.refused = true
      await act(async () => { entry.resolve(response) })
    },
  }
}
const deletes = net => guarded(net).filter(call => call.method === 'DELETE').map(key)
const THREE = ['/701', '/702', '/703'].map(id => `DELETE /api/sonarr/episodefile${id}`)
const ok = () => respond({ success: true })
const refused = () => respond({ error: MSG, code: 'source_changed' }, 409)

test('T-C2: a failed DELETE of the shared file: "2 of 3 files", and only the other files\' episodes are unmonitored', async () => {
  const net = connections()
  const control = controlled(net)
  let error
  const run = deleteAndUnmonitor(tagged(EPISODES)).catch(e => { error = e })
  await control.settle('/api/sonarr/episodefile/701', ok())
  expect(deletes(net)).toEqual(THREE)
  await control.settle('/api/sonarr/episodefile/702', respond({ error: 'Fixture failure' }, 500))
  await control.settle('/api/sonarr/episodefile/703', ok())
  await control.settle('/api/sonarr/episode/monitor', ok())
  await act(async () => { await run })
  expect(error?.message).toBe('2 of 3 files deleted and unmonitored. Some deletes failed; close this sheet to refresh before retrying.')
  expect(guarded(net).filter(call => call.method === 'DELETE').map(key)).toEqual(['/701', '/702', '/703'].map(id => `DELETE /api/sonarr/episodefile${id}`))
  expect(guarded(net).at(-1).body).toEqual({ episodeIds: [21, 24], monitored: false })
})

test('T-C2: the shared file\'s DELETE refused after another succeeded and while a third is pending: counts in files, no unmonitor step', async () => {
  const net = connections()
  const control = controlled(net)
  let error
  const run = deleteAndUnmonitor(tagged(EPISODES)).catch(e => { error = e })
  await control.settle('/api/sonarr/episodefile/701', ok())
  expect(deletes(net)).toEqual(THREE)
  await control.settle('/api/sonarr/episodefile/702', refused())
  await control.settle('/api/sonarr/episodefile/703', ok())
  await act(async () => { await run })
  expect(error?.message).toBe(`${MSG} 2 of 3 files were deleted before the change; the unmonitor step was not sent.`)
  expect(error?.code).toBe('source_changed')
  expect(guarded(net).map(key)).toEqual(['/701', '/702', '/703'].map(id => `DELETE /api/sonarr/episodefile${id}`))
})

test('T-C2: the monitor step refused after the double episode\'s one file was deleted: "The file was deleted"', async () => {
  const net = connections()
  const control = controlled(net)
  let error
  const run = deleteAndUnmonitor(tagged(EPISODES.slice(1, 3))).catch(e => { error = e })
  await control.settle('/api/sonarr/episodefile/702', ok())
  expect(deletes(net)).toEqual(['DELETE /api/sonarr/episodefile/702'])
  await control.settle('/api/sonarr/episode/monitor', refused())
  await act(async () => { await run })
  expect(error?.message).toBe(`${MSG} The file was deleted; the unmonitor step was refused.`)
  expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/702', 'PUT /api/sonarr/episode/monitor'])
  expect(guarded(net).at(-1).body).toEqual({ episodeIds: [22, 23], monitored: false })
})

// ── T-C3, T-C4: through the pages ─────────────────────────────────────────────────────────────────────────────────────

for (const [theme, { mount, ready }] of Object.entries(THEMES)) {
  test(`T-C3: ${theme} season delete over a double episode: one DELETE per file, every episode unmonitored, the usual toast`, async () => {
    const net = connections()
    mount()
    await ready()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete downloaded files in Season 1' }))
    await pressInSheet('Delete and Unmonitor')
    await sheetClosed()
    expect(guarded(net).map(call => [key(call), call.source])).toEqual([
      ['DELETE /api/sonarr/episodefile/701', TOKEN_A], ['DELETE /api/sonarr/episodefile/702', TOKEN_A],
      ['DELETE /api/sonarr/episodefile/703', TOKEN_A], ['PUT /api/sonarr/episode/monitor', TOKEN_A],
    ])
    expect(guarded(net).at(-1).body).toEqual({ episodeIds: [21, 22, 23, 24], monitored: false })
    await waitFor(() => expect(toasts()).toContainEqual({ text: 'Season 1: files deleted and episodes unmonitored in Sonarr', error: false }))
    expect(toasts().filter(t => t.text.startsWith('Delete failed'))).toEqual([])
  })

  test(`T-C4: ${theme} single-episode sheet on half of a double episode names the other half; one DELETE, both unmonitored`, async () => {
    const net = connections()
    mount()
    await ready()
    await openEpisodeSheet(T22)
    expect(sheetText()).toBe(SHARED)
    await pressInSheet('Delete and Unmonitor')
    await sheetClosed()
    expect(guarded(net).map(call => [key(call), call.source])).toEqual([['DELETE /api/sonarr/episodefile/702', TOKEN_A], ['PUT /api/sonarr/episode/monitor', TOKEN_A]])
    expect(guarded(net).at(-1).body).toEqual({ episodeIds: [22, 23], monitored: false })
    await waitFor(() => expect(toasts()).toContainEqual({ text: 'Episode file deleted and its 2 episodes unmonitored', error: false }))
    expect(toasts().filter(t => t.error)).toEqual([])

    // An episode with its own file: today's text, one DELETE, that episode unmonitored, today's toast.
    net.calls.length = 0
    await openEpisodeSheet('Fixture Episode One')
    expect(sheetText()).toBe(OWN)
    await pressInSheet('Delete and Unmonitor')
    await sheetClosed()
    expect(guarded(net).map(key)).toEqual(['DELETE /api/sonarr/episodefile/701', 'PUT /api/sonarr/episode/monitor'])
    expect(guarded(net).at(-1).body).toEqual({ episodeIds: [21], monitored: false })
    await waitFor(() => expect(toasts()).toContainEqual({ text: 'Episode deleted and unmonitored', error: false }))
  })
}

test('T-C4: a file shared three and four ways: the list in season and episode order, "and" before the last, "they are"', async () => {
  connections()
  const extra = [
    ep(25, 5, 702, 'Third part of a fixture episode'),
    { ...ep(26, 1, 702, 'Fourth part of a fixture episode'), seasonNumber: 2 },
    { ...ep(27, 6, 702, 'Fixture part without a file'), hasFile: false },
    ep(28, 7, 704, 'Fixture episode in another file'),
  ]
  const three = render(<EpisodeDeleteSheet ep={EPISODES[1]} episodes={[extra[0], EPISODES[2], EPISODES[1], extra[2], extra[3]]} onDelete={() => {}} onClose={() => {}} />)
  expect(sheetText()).toBe(`Delete “${T22}” from disk and unmonitor it in Sonarr. The same file holds “${T23}” (S01E03) and “Third part of a fixture episode” (S01E05), so they are unmonitored too. The episodes stay in your library.`)
  three.unmount()
  render(<EpisodeDeleteSheet ep={EPISODES[1]} episodes={[extra[1], extra[0], EPISODES[3], EPISODES[2], EPISODES[1], EPISODES[0], extra[2], extra[3]]} onDelete={() => {}} onClose={() => {}} />)
  expect(sheetText()).toBe(`Delete “${T22}” from disk and unmonitor it in Sonarr. The same file holds “${T23}” (S01E03), “Third part of a fixture episode” (S01E05) and “Fourth part of a fixture episode” (S02E01), so they are unmonitored too. The episodes stay in your library.`)
})

// ── T-C5: the capture holds against a re-read from the same connection ──────────────────────────────────────────────

const rereadData = EPISODES.map(item => (item.id === 23 ? { ...item, title: 'Renamed fixture episode', episodeFileId: 799 } : item))

for (const [theme, { mount, ready }] of Object.entries(THEMES)) {
  for (const how of ['timer', 'event']) {
    test(`T-C5: ${theme}: the list re-reads by ${how} after the shared-file sheet opened; the sheet and its press keep the capture`, async () => {
      const polls = holdPolls()
      const net = connections()
      mount()
      await ready()
      await openEpisodeSheet(T22)
      expect(sheetText()).toBe(SHARED)
      net.conns.A.episodes = rereadData
      const before = net.calls.length
      if (how === 'timer') await polls.tick(15000)
      else await emit('sonarr')
      await waitFor(() => expect(net.calls.slice(before).some(call => call.read && /\/episodes$/.test(call.url))).toBe(true))
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      expect(sheetText()).toBe(SHARED)
      await pressInSheet('Delete and Unmonitor')
      await sheetClosed()
      expect(guarded(net).map(call => [key(call), call.source])).toEqual([['DELETE /api/sonarr/episodefile/702', TOKEN_A], ['PUT /api/sonarr/episode/monitor', TOKEN_A]])
      expect(guarded(net).at(-1).body).toEqual({ episodeIds: [22, 23], monitored: false })
    })
  }
}

// ── T-C6: mixed captured tokens on the shared-file path ─────────────────────────────────────────────────────────────

test('T-C6: the shared-file sheet with a sharing episode from another connection sends nothing destructive and leaves only Cancel', async () => {
  const net = connections()
  const [e21, e22, e24] = [0, 1, 3].map(i => tagSource([copy(EPISODES[i])], TOKEN_A)[0])
  const e23 = tagSource([copy(EPISODES[2])], TOKEN_B)[0]
  const listener = vi.fn()
  const stop = onSourceChanged(listener)
  function Wired({ onToast }) {
    const actions = useMediaActions(onToast)
    return <EpisodeDeleteSheet ep={e22} episodes={[e21, e22, e23, e24]} onDelete={(held, sharing) => actions.deleteEpisode(held, sharing)} onClose={() => {}} />
  }
  try {
    render(<Host library={false}>{onToast => <Wired onToast={onToast} />}</Host>)
    expect(sheetText()).toBe(SHARED)
    await pressInSheet('Delete and Unmonitor')
    expect(await within(openSheet()).findByRole('alert')).toHaveTextContent(MSG)
    expect(net.calls.filter(call => call.method === 'DELETE' || call.method === 'PUT' || call.method === 'POST')).toEqual([])
    expect(guarded(net)).toEqual([])
    expect(listener).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(toasts()).toContainEqual({ text: `Delete failed: ${MSG}`, error: true }))
    expect(actionButtons()).toEqual([])
    expect(within(openSheet()).getByRole('button', { name: 'Cancel' })).toBeEnabled()
    expect(sheetText()).toBe(SHARED)
  } finally { stop() }
})

// ── T-C7: the connection switches while the shared-file sheet is open ───────────────────────────────────────────────

const onB = EPISODES.map(item => (item.id === 23 ? { ...item, title: 'Another fixture episode on B', episodeFileId: 799 } : item))

for (const [theme, { mount, ready }] of Object.entries(THEMES)) {
  for (const how of ['timer', 'event']) {
    test(`T-C7: ${theme}: the list re-reads by ${how} from B while the shared-file sheet is open; the press is refused with the opening token`, async () => {
      const polls = holdPolls()
      const net = connections({ B: { episodes: onB } })
      mount()
      await ready()
      await openEpisodeSheet(T22)
      expect(sheetText()).toBe(SHARED)
      net.current = 'B'
      const before = net.calls.length
      if (how === 'timer') await polls.tick(15000)
      else await emit('sonarr')
      await waitFor(() => expect(net.calls.slice(before).some(call => call.from === 'B' && call.read && /\/episodes$/.test(call.url))).toBe(true))
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      expect(sheetText()).toBe(SHARED)
      await pressInSheet('Delete and Unmonitor')
      expect(await within(openSheet()).findByRole('alert')).toHaveTextContent(MSG)
      expect(guarded(net).map(call => [key(call), call.source, Boolean(call.refused)])).toEqual([['DELETE /api/sonarr/episodefile/702', TOKEN_A, true]])
      expect(net.calls.filter(call => call.reached === 'B')).toEqual([])
      expect(guarded(net).filter(call => call.method === 'PUT')).toEqual([])
      expect(actionButtons()).toEqual([])
      expect(within(openSheet()).getByRole('button', { name: 'Cancel' })).toBeEnabled()
      expect(sheetText()).toBe(SHARED)
    })
  }
}
