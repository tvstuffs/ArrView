import React from 'react'
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import MoviesTab from '../../src/components/MoviesTab'
import ShowsTab from '../../src/components/ShowsTab'
import MoviesPage from '../../src/components/modern/MoviesPage'
import MoviePage from '../../src/components/modern/MoviePage'
import ShowPage from '../../src/components/modern/ShowPage'
import Icon from '../../src/components/Icon'
import { ServerEventsProvider } from '../../src/hooks/lifecycle'
import { LibraryProvider } from '../../src/components/modern/LibraryProvider'
import { reply, series, episodes, config, stubFetch, stubMedia, resetEnvironment, past } from './modern-helpers'

// D218: a movie without Download shows Search in its place (the same MoviesSearch), and a downloaded episode gets Search
// (EpisodeSearch) and Interactive search beside its delete button, in both themes. Nothing destructive, no source token.
const TOKEN = 'fixtureSearchToken_0123456789ab'
// List answers carry a source token, so a Search that wrongly sent one would show it.
const tokened = data => ({ ...reply(data), headers: { get: name => (String(name).toLowerCase() === 'x-arrview-source' ? TOKEN : null) } })
const movie = (id, title, extra = {}) => ({ id, title, year: 2024, studio: 'Fixture Studio', monitored: true, hasFile: false, isAvailable: true, status: 'released', added: past(id), images: [], ...extra })
const FIVE = [
  movie(61, 'Downloaded Fixture Movie', { hasFile: true, movieFile: { id: 9 } }),
  movie(62, 'Unmonitored Fixture Movie', { monitored: false }),
  movie(63, 'Unreleased Fixture Movie', { isAvailable: false, status: 'announced' }),
  movie(64, 'Downloaded Unmonitored Fixture Movie', { hasFile: true, monitored: false, movieFile: { id: 10 } }),
  movie(65, 'Missing Fixture Movie'),
]
const SEARCHABLE = FIVE.filter(m => m.id !== 65)
const MISSING = FIVE.find(m => m.id === 65)

let restoreMedia
beforeEach(() => { resetEnvironment(); restoreMedia = stubMedia({ phone: false, hover: true }); window.scrollTo = vi.fn(); window.location.hash = '' })
afterEach(() => { restoreMedia(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.location.hash = '' })

// Every command post waits until the test answers it, so the disabled state can be seen.
function stub(answer = () => reply({ id: 1 })) {
  const pending = []
  const held = () => new Promise(resolve => pending.push(() => resolve(answer())))
  const fn = stubFetch({
    '/api/radarr/movies': () => tokened(FIVE),
    '/api/radarr/command': held,
    '/api/sonarr/command': (url, init) => (init?.method === 'POST' ? held() : reply({ id: 5, status: 'queued' })),
    '/api/sonarr/series': url => (url.includes('/episodes') ? tokened(episodes) : tokened(series)),
  })
  return { fn, pending }
}
const posts = (fn, url) => fn.calls.filter(call => call.url === url && call.init?.method === 'POST')
const tokenOf = call => new Headers(call.init?.headers || undefined).get('X-ArrView-Source')

// `disables`: a movie's Search is disabled while its post is pending, as its Download is; an episode's Download and Search
// have no such state (B6: the same feedback as Download).
async function pressSearch({ fn, pending }, button, url, body, toast, message, type, disables = true) {
  const before = posts(fn, url).length
  fireEvent.click(button)
  await waitFor(() => expect(pending.length).toBeGreaterThan(0))
  if (disables) expect(button).toBeDisabled()
  const sent = posts(fn, url)
  expect(sent).toHaveLength(before + 1)
  expect(JSON.parse(sent.at(-1).init.body)).toEqual(body)
  expect(tokenOf(sent.at(-1))).toBeNull()
  await act(async () => { pending.shift()() })
  await waitFor(() => expect(toast).toHaveBeenCalledWith(message, type))
  await waitFor(() => expect(button).not.toBeDisabled())
}

const iconPath = name => {
  const { container, unmount } = render(<Icon name={name} />)
  const d = container.querySelector('path').getAttribute('d')
  unmount()
  return d
}

// ── T-B1: Classic movies ──────────────────────────────────────────────────────────────────────────────────────────────

const classicCard = (container, title) => [...container.querySelectorAll('.movie-card, .movie-tile')]
  .find(card => card.querySelector('.movie-title, .tile-title')?.textContent === title)

for (const view of ['list', 'posters', 'small']) {
  test(`T-B1: Classic movies (${view}): Search where Download is not, MoviesSearch with the movie id, disabled while pending, the toast`, async () => {
    localStorage.setItem('arrview.ui.v1.movies.view', JSON.stringify(view))
    const net = stub()
    const toast = vi.fn()
    const { container } = render(<MoviesTab onToast={toast} />)
    await screen.findAllByText('Missing Fixture Movie')
    for (const m of SEARCHABLE) {
      const card = classicCard(container, m.title)
      const search = within(card).getByRole('button', { name: 'Search' })
      expect(within(card).queryByRole('button', { name: 'Download' }), m.title).toBeNull()
      expect(search).toHaveClass('btn', 'btn-secondary', 'btn-sm', view === 'list' ? 'ml-auto' : 'tile-search')
      expect(search).not.toHaveClass('btn-attn')
      expect(search.querySelector('path').getAttribute('d')).toBe(iconPath('arrows-clockwise'))
    }
    const missing = classicCard(container, MISSING.title)
    expect(within(missing).getByRole('button', { name: 'Download' })).toBeInTheDocument()
    expect(within(missing).queryByRole('button', { name: 'Search' })).toBeNull()
    for (const m of [FIVE[0], FIVE[3]]) {
      await pressSearch(net, within(classicCard(container, m.title)).getByRole('button', { name: 'Search' }), '/api/radarr/command',
        { name: 'MoviesSearch', movieIds: [m.id] }, toast, `Searching for "${m.title}"`, 'success')
    }
  })
}

test('T-B1: Classic movie Search that fails toasts "Search failed"', async () => {
  const net = stub(() => reply({ error: 'Fixture failure' }, false))
  const toast = vi.fn()
  const { container } = render(<MoviesTab onToast={toast} />)
  await screen.findAllByText('Missing Fixture Movie')
  await pressSearch(net, within(classicCard(container, FIVE[2].title)).getByRole('button', { name: 'Search' }), '/api/radarr/command',
    { name: 'MoviesSearch', movieIds: [63] }, toast, 'Search failed: Fixture failure', 'error')
})

// ── T-B2: Modern movies ───────────────────────────────────────────────────────────────────────────────────────────────

const modernCard = (container, title, view) => (view === 'list'
  ? [...container.querySelectorAll('.m-row')].find(row => row.querySelector('.m-row-title').textContent === title)
  : [...container.querySelectorAll('.m-tilewrap')].find(wrap => wrap.querySelector('.m-tile').getAttribute('aria-label') === title))

for (const [view, variant] of [['list', 'row'], ['posters', 'overlay'], ['small', 'overlay-small']]) {
  test(`T-B2: Modern movies (${view}, MovieActions '${variant}'): Search where Download is not, with the same request, state and toast`, async () => {
    localStorage.setItem('arrview.ui.v1.movies.view', JSON.stringify(view))
    const net = stub()
    const toast = vi.fn()
    const { container } = render(<LibraryProvider><MoviesPage phone={false} onToast={toast} /></LibraryProvider>)
    await waitFor(() => expect(modernCard(container, MISSING.title, view)).toBeTruthy())
    const clockwise = iconPath('arrows-clockwise'), glass = iconPath('magnifying-glass')
    for (const m of SEARCHABLE) {
      const card = modernCard(container, m.title, view)
      const search = within(card).getByRole('button', { name: 'Search' })
      expect(within(card).queryByRole('button', { name: 'Download' }), m.title).toBeNull()
      expect(within(card).getByRole('button', { name: 'Interactive Search' })).toBeInTheDocument()
      expect(within(card).getByRole('button', { name: `Delete ${m.title}` })).toBeInTheDocument()
      const paths = [...search.querySelectorAll('path')].map(path => path.getAttribute('d'))
      expect(paths).toContain(clockwise)
      expect(paths).not.toContain(glass)
      if (variant === 'overlay-small') {
        expect(search).toHaveClass('btn', 'btn-icon')
        expect(search).toHaveAttribute('aria-label', 'Search')
        expect(search).toHaveAttribute('title', 'Search')
        expect(search.textContent.trim()).toBe('')
      } else {
        expect(search).toHaveClass('btn', 'btn-secondary', 'btn-sm')
        expect(search.textContent.trim()).toBe('Search')
      }
    }
    const missing = modernCard(container, MISSING.title, view)
    expect(within(missing).getByRole('button', { name: 'Download' })).toBeInTheDocument()
    expect(within(missing).queryByRole('button', { name: 'Search' })).toBeNull()
    for (const m of [FIVE[1], FIVE[3]]) {
      await pressSearch(net, within(modernCard(container, m.title, view)).getByRole('button', { name: 'Search' }), '/api/radarr/command',
        { name: 'MoviesSearch', movieIds: [m.id] }, toast, `Searching for "${m.title}"`, 'success')
    }
  })
}

test("T-B2: Modern movie page (MovieActions 'page'): Search for each state without Download, Download for the missing one", async () => {
  for (const m of FIVE) {
    const net = stub()
    const toast = vi.fn()
    render(<LibraryProvider><MoviePage id={String(m.id)} phone={false} onToast={toast} /></LibraryProvider>)
    await screen.findByRole('heading', { level: 1, name: m.title })
    if (m.id === MISSING.id) {
      expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Search' })).toBeNull()
    } else {
      const search = screen.getByRole('button', { name: 'Search' })
      expect(search).toHaveClass('btn', 'btn-secondary', 'btn-sm')
      expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Interactive Search' })).toBeInTheDocument()
      await pressSearch(net, search, '/api/radarr/command', { name: 'MoviesSearch', movieIds: [m.id] }, toast, `Searching for "${m.title}"`, 'success')
    }
    cleanup()
    vi.unstubAllGlobals()
  }
})

test('T-B2: Modern movie page Search that fails toasts "Search failed"', async () => {
  const net = stub(() => reply({ error: 'Fixture failure' }, false))
  const toast = vi.fn()
  render(<LibraryProvider><MoviePage id="61" phone={false} onToast={toast} /></LibraryProvider>)
  await screen.findByRole('heading', { level: 1, name: 'Downloaded Fixture Movie' })
  await pressSearch(net, screen.getByRole('button', { name: 'Search' }), '/api/radarr/command',
    { name: 'MoviesSearch', movieIds: [61] }, toast, 'Search failed: Fixture failure', 'error')
})

// ── T-B3, T-B4: downloaded episodes ──────────────────────────────────────────────────────────────────────────────────

const INTERACTIVE = 'Interactive search — pick a release manually'
const names = scope => within(scope).queryAllByRole('button').map(button => button.getAttribute('aria-label') || button.textContent.trim())

const THEMES = {
  Classic: async toast => {
    render(<ShowsTab onToast={toast} sonarrUrl="http://sonarr.invalid" onUpcoming={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Episodes for Alpha Show' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Season 2' }))
    await screen.findByText('Return')
    return title => screen.getByText(title, { selector: '.ep-title' }).closest('.episode-row').querySelector('.ep-right')
  },
  Modern: async toast => {
    render(<ServerEventsProvider><LibraryProvider><ShowPage id="1" phone={false} onToast={toast} config={config} /></LibraryProvider></ServerEventsProvider>)
    await screen.findByRole('heading', { level: 3, name: 'Return' })
    return title => screen.getByRole('heading', { level: 3, name: title }).closest('li').querySelector('.m-ep-actions')
  },
}

for (const [theme, open] of Object.entries(THEMES)) {
  test(`T-B3/T-B4: ${theme}: a downloaded episode has Search and Interactive search before its delete button; missing and upcoming are unchanged`, async () => {
    const net = stub()
    const toast = vi.fn()
    const actionsOf = await open(toast)
    const done = actionsOf('Return')
    expect(names(done)).toEqual(['Search', INTERACTIVE, 'Delete and unmonitor Return'])
    const search = within(done).getByRole('button', { name: 'Search' })
    expect(search).toHaveClass('btn', 'btn-secondary', theme === 'Classic' ? 'btn-xs' : 'btn-sm')
    expect(search.querySelector('path').getAttribute('d')).toBe(iconPath('arrows-clockwise'))
    expect(within(done).getByRole('button', { name: INTERACTIVE })).toHaveAttribute('title', INTERACTIVE)
    expect(within(done).getByRole('button', { name: INTERACTIVE }).querySelector('path').getAttribute('d')).toBe(iconPath('magnifying-glass'))
    const okBadge = theme === 'Classic' ? done.querySelector('.badge-success') : done.querySelector('.m-ok')
    expect(okBadge.nextElementSibling).toBe(search)
    expect(names(actionsOf('Gone Missing'))).toEqual(['Download', INTERACTIVE])
    expect(names(actionsOf('Coming Up'))).toEqual([])

    await pressSearch(net, search, '/api/sonarr/command', { name: 'EpisodeSearch', episodeIds: [201] }, toast, 'Episode search queued…', 'info', false)
    for (const call of net.fn.calls.filter(call => call.init?.method && call.init.method !== 'GET')) expect(tokenOf(call)).toBeNull()
    expect(net.fn.calls.filter(call => ['DELETE', 'PUT'].includes(call.init?.method))).toEqual([])

    fireEvent.click(within(actionsOf('Return')).getByRole('button', { name: INTERACTIVE }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Interactive Search')).toBeInTheDocument()
    expect(net.fn.calls.filter(call => ['DELETE', 'PUT'].includes(call.init?.method))).toEqual([])
  })
}
