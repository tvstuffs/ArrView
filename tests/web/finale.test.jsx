import React from 'react'
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import { collapse, movieEntries, entryLabel, timeText } from '../../src/upcoming'
import ShowsTab from '../../src/components/ShowsTab'
import ShowPage from '../../src/components/modern/ShowPage'
import UpcomingTab from '../../src/components/UpcomingTab'
import Dashboard from '../../src/components/Dashboard'
import { ServerEventsProvider } from '../../src/hooks/lifecycle'
import { LibraryProvider } from '../../src/components/modern/LibraryProvider'
import { series, config, stubFetch, stubMedia, resetEnvironment } from './modern-helpers'

// D225: Sonarr 4 marks finales with `finaleType` ('series', 'season', 'midseason'). The tag shows on the show page and in
// Upcoming in both themes; a group shows its highest finale; anything else shows nothing. src/finale.js is tested only
// through collapse/entryLabel and the rendered pages, which exist on the base, so each test is red on its own values.
const LABELS = ['Series Finale', 'Season Finale', 'Midseason Finale']
const ABSENT = Symbol('absent')
const KNOWN = [
  ['series', 'series', 'Series Finale'], ['season', 'season', 'Season Finale'], ['midseason', 'midseason', 'Midseason Finale'],
  ['SEASON', 'season', 'Season Finale'], ['Season', 'season', 'Season Finale'], ['MidSeason', 'midseason', 'Midseason Finale'],
  ['SERIES', 'series', 'Series Finale'],
]
const UNKNOWN = ['special', 'bogus', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'Constructor', ABSENT, null, '', 3]
const shown = value => (value === ABSENT ? 'absent' : JSON.stringify(value))

// ── Logic (src/upcoming.js) ───────────────────────────────────────────────────────────────────────────────────────────

// Fixed local clock: 2026-10-17 12:00; the episodes air the next evening (or the evening before, for the aired cases).
const NOW = new Date(2026, 9, 17, 12, 0).getTime()
const LATER = new Date(2026, 9, 18, 21, 0).toISOString()
const EARLIER = new Date(2026, 9, 16, 21, 0).toISOString()
const fixtureShow = { id: 7, title: 'Fixture Show' }
function episode(id, number, finaleType = ABSENT, extra = {}) {
  const ep = { id, seriesId: 7, seasonNumber: 1, episodeNumber: number, title: `Fixture Finale Episode ${number}`, airDateUtc: LATER, hasFile: false, series: fixtureShow, ...extra }
  if (finaleType !== ABSENT) ep.finaleType = finaleType
  return ep
}
const single = (finaleType, extra) => collapse([episode(1, 10, finaleType, extra)], NOW)[0]
const drop = (...types) => collapse(types.map((type, i) => episode(i + 1, i + 1, type)), NOW)[0]

function expectNoFinale(entry, plain) {
  expect(entry.finale).toBe(null)
  const label = entryLabel(entry)
  for (const text of LABELS) expect(label).not.toContain(text)
  for (const text of ['function', '[object', 'undefined']) expect(label).not.toContain(text)
  expect(label).toBe(entryLabel(plain))
}

test('T-A1: the three finale values and their case variants give the lower-case key and the label', () => {
  for (const [input, key, label] of KNOWN) {
    const entry = single(input)
    expect(entry.finale, `finaleType ${shown(input)}`).toBe(key)
    expect(entryLabel(entry)).toContain(`, ${label}`)
  }
})

test('T-A1: a known value is labelled, while unknown, inherited, empty and non-string values show nothing', () => {
  const known = single('season')
  expect(known.finale).toBe('season')
  expect(entryLabel(known)).toContain(', Season Finale')
  for (const value of UNKNOWN) {
    const entry = single(value)
    expectNoFinale(entry, single(ABSENT))
    expect(entry.finale, `finaleType ${shown(value)}`).toBe(null)
  }
})

test('T-A2: a group shows its highest finale (series, then season, then midseason); unknown values never win', () => {
  expect(drop('midseason', 'season').finale).toBe('season')
  expect(drop('season', 'midseason').finale).toBe('season')
  expect(drop('series', 'midseason').finale).toBe('series')
  for (const order of [['season', 'series', 'midseason'], ['midseason', 'season', 'series'], ['series', 'season', 'midseason'], ['midseason', 'series', 'season']]) {
    expect(drop(...order).finale, order.join(' + ')).toBe('series')
  }
  expect(drop('bogus', 'midseason').finale).toBe('midseason')
  expect(drop('constructor', 'season').finale).toBe('season')
  expect(drop('__proto__', 'MidSeason').finale).toBe('midseason')
  expect(drop('bogus', 'constructor').finale).toBe(null)
  expect(drop(ABSENT, null).finale).toBe(null)
  expect(drop('hasOwnProperty', ABSENT, '').finale).toBe(null)
  const window = { firstDay: '2026-10-16', lastDay: '2026-10-31' }
  const films = movieEntries([{ id: 3, title: 'Fixture Film', monitored: true, hasFile: false, isAvailable: true, digitalRelease: '2026-10-20T00:00:00Z' }], window, NOW)
  expect(films).toHaveLength(1)
  expect(films[0].finale).toBe(null)
})

test('T-A3: entryLabel puts the finale after the time and before the status, for an episode and for a drop', () => {
  const when = iso => `${new Date(iso).toLocaleDateString(undefined, { weekday: 'long' })} ${timeText(Date.parse(iso))}`
  const downloaded = single('season', { hasFile: true })
  expect(entryLabel(downloaded)).toBe(`Fixture Show, season 1, episode 10, ${when(LATER)}, Season Finale, Downloaded`)
  const missing = single('series', { airDateUtc: EARLIER })
  expect(entryLabel(missing)).toBe(`Fixture Show, season 1, episode 10, ${when(EARLIER)}, Series Finale, Missing`)
  const upcoming = single('midseason')
  expect(entryLabel(upcoming)).toBe(`Fixture Show, season 1, episode 10, ${when(LATER)}, Midseason Finale`)
  const partial = collapse([episode(1, 1, 'midseason', { airDateUtc: EARLIER, hasFile: true }), episode(2, 2, 'season', { airDateUtc: EARLIER })], NOW)[0]
  expect(entryLabel(partial)).toBe(`Fixture Show, season 1, episodes 1 to 2, ${when(EARLIER)}, Season Finale, 1 of 2 downloaded`)
  const plain = collapse([episode(1, 1, ABSENT, { airDateUtc: EARLIER, hasFile: true }), episode(2, 2, 'bogus', { airDateUtc: EARLIER })], NOW)[0]
  expect(entryLabel(plain)).toBe(`Fixture Show, season 1, episodes 1 to 2, ${when(EARLIER)}, 1 of 2 downloaded`)
})

// ── Show pages ────────────────────────────────────────────────────────────────────────────────────────────────────────

const aired = new Date(Date.now() - 30 * 86400000).toISOString()
const ROWS = [
  ['series', 'Series Finale'], ['season', 'Season Finale'], ['midseason', 'Midseason Finale'], ['SEASON', 'Season Finale'],
  ['constructor', null], ['__proto__', null], ['special', null], [null, null], [ABSENT, null],
]
const showEpisodes = ROWS.map(([type], i) => {
  const ep = { id: 600 + i, seriesId: 1, seasonNumber: 1, episodeNumber: i + 1, title: `Fixture Tag Episode ${i + 1}`, hasFile: i % 2 === 0, episodeFileId: i % 2 === 0 ? 900 + i : undefined, airDateUtc: aired }
  if (type !== ABSENT) ep.finaleType = type
  return ep
})
const showSeries = [{ ...series[0], seasons: [{ seasonNumber: 1, statistics: { totalEpisodeCount: 9, episodeFileCount: 5, episodeCount: 9 } }] }]
const hiddenFromReaders = el => Boolean(el.closest('[aria-hidden="true"]'))

let restoreMedia
beforeEach(() => { resetEnvironment(); restoreMedia = stubMedia({ phone: false, hover: true }); window.scrollTo = vi.fn(); window.location.hash = '' })
afterEach(() => { restoreMedia(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.location.hash = '' })

test('T-A4: Classic show page: the known finales show as a muted tag after the title; the rest show nothing', async () => {
  stubFetch({}, { series: showSeries, episodes: showEpisodes })
  render(<ShowsTab onToast={() => {}} sonarrUrl="http://sonarr.invalid" onUpcoming={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Episodes for Alpha Show' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Season 1' }))
  await screen.findByText('Fixture Tag Episode 1')
  ROWS.forEach(([type, label], i) => {
    const title = screen.getByText(`Fixture Tag Episode ${i + 1}`)
    const row = title.closest('.episode-row')
    const tag = row.querySelector('.ep-finale')
    if (label) {
      expect(tag, `finaleType ${shown(type)}`).not.toBeNull()
      expect(tag).toHaveTextContent(new RegExp(`^${label}$`))
      expect(tag).toHaveClass('badge', 'badge-muted', 'text-xs')
      expect(title.nextElementSibling).toBe(tag)
      expect(title).toHaveClass('truncate')
      expect(title).toHaveAttribute('title', `Fixture Tag Episode ${i + 1}`)
      expect(tag.hasAttribute('aria-hidden')).toBe(false)
      expect(hiddenFromReaders(tag)).toBe(false)
      expect(tag.querySelector('svg')).toBeNull()
    } else {
      expect(tag, `finaleType ${shown(type)}`).toBeNull()
      expect(row.textContent).not.toContain('Finale')
    }
  })
  expect(document.querySelectorAll('.ep-finale')).toHaveLength(4)
})

function Host({ children }) {
  return <ServerEventsProvider><LibraryProvider>{children}</LibraryProvider></ServerEventsProvider>
}

test('T-A5: Modern show page: the heading reads the title and the finale; the rest read the title alone', async () => {
  stubFetch({}, { series: showSeries, episodes: showEpisodes })
  render(<Host><ShowPage id="1" phone={false} onToast={() => {}} config={config} /></Host>)
  await screen.findByRole('heading', { level: 3, name: /^Fixture Tag Episode 1\b/ })
  ROWS.forEach(([type, label], i) => {
    const title = `Fixture Tag Episode ${i + 1}`
    if (label) {
      const heading = screen.getByRole('heading', { level: 3, name: `${title} ${label}` })
      const tag = heading.querySelector('.m-finale')
      expect(tag).toHaveTextContent(new RegExp(`^${label}$`))
      expect(tag.querySelector('svg')).toBeNull()
      expect(hiddenFromReaders(tag)).toBe(false)
    } else {
      const heading = screen.getByRole('heading', { level: 3, name: title })
      expect(heading.textContent, `finaleType ${shown(type)}`).toBe(title)
      expect(heading.closest('li').querySelector('.m-finale')).toBeNull()
    }
  })
  expect(document.querySelectorAll('.m-finale')).toHaveLength(4)
})

// ── Upcoming ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// Fixed clock: Wednesday 2026-10-28 12:00 local.
const CLOCK = new Date(2026, 9, 28, 12, 0)
const L = (day, hour) => new Date(2026, 9, day, hour).toISOString()
const showOf = (id, title) => ({ id, title, images: [] })
const calEp = (id, show, number, airDateUtc, finaleType = ABSENT) => {
  const ep = { id, seriesId: show.id, seasonNumber: 1, episodeNumber: number, title: `Fixture episode ${number}`, airDateUtc, hasFile: false, series: show }
  if (finaleType !== ABSENT) ep.finaleType = finaleType
  return ep
}
const SINGLE = showOf(21, 'Single Finale Show'), DROP = showOf(22, 'Drop Finale Show'), MIXED = showOf(23, 'Mixed Finale Show')
const INHERITED = showOf(24, 'Inherited Name Show'), PLAIN = showOf(25, 'Plain Show')
const calendar = [
  calEp(1, SINGLE, 10, L(29, 21), 'season'),
  calEp(2, DROP, 1, L(30, 21), 'midseason'), calEp(3, DROP, 2, L(30, 21), 'series'), calEp(4, DROP, 3, L(30, 21)),
  calEp(5, MIXED, 1, L(31, 21), 'bogus'), calEp(6, MIXED, 2, L(31, 21), 'MIDSEASON'),
  calEp(7, INHERITED, 1, L(29, 20), '__proto__'), calEp(8, PLAIN, 1, L(29, 19)),
]
const EXPECTED = [['Single Finale Show', 'Season Finale'], ['Drop Finale Show', 'Series Finale'], ['Mixed Finale Show', 'Midseason Finale'],
  ['Inherited Name Show', null], ['Plain Show', null]]
const entryOf = title => collapse(calendar, CLOCK.getTime()).find(entry => entry.title === title)

test('T-A6: Classic Upcoming: a finale entry shows the tag after the subtitle and in the button name; a drop shows its highest', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(CLOCK)
  stubFetch({}, { calendar })
  render(<UpcomingTab config={config} />)
  await screen.findByText('Single Finale Show')
  for (const [title, label] of EXPECTED) {
    const row = screen.getByText(title).closest('button.upcoming-row')
    const tag = row.querySelector('.upcoming-finale')
    if (label) {
      expect(tag, title).not.toBeNull()
      expect(tag).toHaveTextContent(new RegExp(`^${label}$`))
      expect(tag).toHaveClass('badge', 'badge-muted')
      expect(tag.previousElementSibling.textContent).toBe(row.querySelector('.upcoming-info > span').textContent)
      expect(tag.nextElementSibling.tagName).toBe('TIME')
      expect(row).toHaveAccessibleName(new RegExp(label))
    } else {
      expect(tag, title).toBeNull()
      expect(row.textContent).not.toContain('Finale')
    }
  }
})

async function openModernUpcoming(view) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(CLOCK)
  if (view) localStorage.setItem('arrview.ui.v1.upcoming.view', JSON.stringify(view))
  stubFetch({}, { calendar })
  window.location.hash = '#/upcoming'
  render(<Dashboard config={config} onConfigSaved={() => {}} />)
  await waitFor(() => expect(screen.queryByText('Loading upcoming…')).toBeNull())
}

for (const [view, selector, parent] of [['thumbs', '.m-utile-badge', '.m-utile-badgerow'], ['list', '.m-finale', '.m-ulist-text']]) {
  test(`T-A7: Modern Upcoming (${view}): the finale tag shows and the link label includes it; a drop shows its highest`, async () => {
    await openModernUpcoming(view === 'list' ? 'list' : null)
    for (const [title, label] of EXPECTED) {
      const entry = entryOf(title)
      const link = screen.getByRole('link', { name: entryLabel(entry) })
      expect(link.getAttribute('aria-label')).toBe(entryLabel(entry))
      const tags = [...link.querySelectorAll(selector)].filter(tag => LABELS.includes(tag.textContent))
      if (label) {
        expect(entryLabel(entry), title).toContain(`, ${label}`)
        expect(tags.map(tag => tag.textContent)).toEqual([label])
        expect(tags[0].parentElement).toBe(link.querySelector(parent))
        expect(tags[0].parentElement.lastElementChild).toBe(tags[0])
        expect(tags[0].querySelector('svg')).toBeNull()
      } else {
        expect(tags, title).toEqual([])
        expect(link.textContent).not.toContain('Finale')
        expect(link.getAttribute('aria-label')).not.toContain('Finale')
      }
    }
    if (view === 'thumbs') {
      const dropTile = screen.getByRole('link', { name: entryLabel(entryOf('Drop Finale Show')) })
      const badges = [...dropTile.querySelector('.m-utile-badgerow').children].map(badge => badge.textContent)
      expect(badges.at(-2)).toBe('3 episodes')
      expect(badges.at(-1)).toBe('Series Finale')
    } else {
      const row = screen.getByRole('link', { name: entryLabel(entryOf('Single Finale Show')) })
      expect([...row.querySelector('.m-ulist-text').children].map(child => child.className)).toEqual(['m-row-title', 'm-row-meta', 'm-finale'])
    }
    // The link is the whole accessible name of the entry (no aria-hidden part is added).
    expect(within(document.body).queryAllByText('Season Finale').every(tag => !hiddenFromReaders(tag))).toBe(true)
  })
}
