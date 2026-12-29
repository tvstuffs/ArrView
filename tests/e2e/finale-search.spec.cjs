const { test, expect } = require('@playwright/test')
const { seedClassic } = require('./classic.cjs')

// Job 016 (server 2.1): finale tags on the show page and in Upcoming (D225), Search for movies without Download and for
// downloaded episodes (D218), and one delete per shared file for a double episode. Runs in the fixture's `finale-search`
// library; every test switches back to `legacy` afterwards. The service worker is blocked so the page sees its own requests.
test.use({ serviceWorkers: 'block' })
const BASE = 'https://localhost:18778'
const SHOW = 'Fixture Show with a long title'
const EP11 = 'Downloaded episode with a long descriptive title'
const EP12 = 'Missing episode with a long title'
const EP13 = 'Upcoming episode'
const EP14 = 'First half of a fixture double episode'
const EP15 = 'Second half of a fixture double episode'
const MOVIE35 = 'Downloaded Fixture Movie'
const SEARCH_TITLES = ['Downloaded Fixture Movie', 'Unmonitored Fixture Movie', 'Unreleased Fixture Movie']
const MISSING_MOVIE = 'Fixture Movie with a long descriptive title'
const EPISODES_LIST = /^\/api\/sonarr\/series\/1\/episodes$/
const exact = text => new RegExp(`^${text}$`)

test.beforeEach(async ({ request }) => { expect((await request.post('/__fixture/library', { data: { scenario: 'finale-search' } })).status()).toBe(204) })
test.afterEach(async ({ request }) => { await request.post('/__fixture/library', { data: { scenario: 'legacy' } }) })

const newContext = (browser, { width = 1280, touch = false, classic = false } = {}) => browser.newContext({
  viewport: { width, height: 900 }, hasTouch: touch, ignoreHTTPSErrors: true, serviceWorkers: 'block', locale: 'en-US', colorScheme: 'dark',
}).then(async ctx => { if (classic) await seedClassic(ctx); return ctx })
const nav = (page, name) => page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name, exact: true }).click()
const setPref = (page, key, value) => page.evaluate(([k, v]) => localStorage.setItem(`arrview.ui.v1.${k}`, JSON.stringify(v)), [key, value])
const log = async request => (await (await request.get('/__fixture/requests')).json())

// No sideways scrolling, and every given element's box lies horizontally inside the viewport.
async function fits(page, locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
  const width = await page.evaluate(() => document.documentElement.clientWidth)
  if (!locator) return
  const boxes = await locator.evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width } }))
  expect(boxes.length).toBeGreaterThan(0)
  for (const box of boxes) {
    expect(box.width).toBeGreaterThan(0)
    expect(box.left).toBeGreaterThanOrEqual(-0.5)
    expect(box.right).toBeLessThanOrEqual(width + 0.5)
  }
}

const SHOW_PAGE = {
  Modern: async page => {
    await page.goto(`${BASE}/#/shows/1`)
    await expect(page.locator('main h1')).toHaveText(SHOW)
    await expect(page.getByRole('heading', { level: 3, name: new RegExp(`^${EP15}`) })).toBeVisible()
  },
  Classic: async page => {
    await page.goto(BASE)
    await nav(page, 'Shows')
    await page.getByRole('button', { name: `Episodes for ${SHOW}` }).click()
    await page.getByRole('button', { name: 'Season 1', exact: true }).click()
    await expect(page.getByText(EP15, { exact: true })).toBeVisible()
  },
}
const TAG = { Modern: '.m-finale', Classic: '.ep-finale' }
// The row or list item of one episode, and the scope of its action buttons.
const episodeRow = (page, theme, title) => (theme === 'Modern'
  ? page.locator('li.m-ep').filter({ has: page.getByRole('heading', { level: 3, name: new RegExp(`^${title}`) }) })
  : page.locator('.episode-row-wrap').filter({ has: page.getByText(title, { exact: true }) }))

// ── T-E1 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

for (const theme of ['Modern', 'Classic']) {
  test(`T-E1 ${theme}: finale tags on the show page and in Upcoming`, async ({ browser }) => {
    const ctx = await newContext(browser, { classic: theme === 'Classic' })
    const page = await ctx.newPage()
    await SHOW_PAGE[theme](page)
    await expect(episodeRow(page, theme, EP12).locator(TAG[theme])).toHaveText('Midseason Finale')
    await expect(episodeRow(page, theme, EP15).locator(TAG[theme])).toHaveText('Season Finale')
    await expect(episodeRow(page, theme, EP13).locator(TAG[theme])).toHaveCount(0)
    await expect(episodeRow(page, theme, EP11).locator(TAG[theme])).toHaveCount(0)
    await expect(episodeRow(page, theme, EP14).locator(TAG[theme])).toHaveCount(0)
    if (theme === 'Modern') {
      await expect(page.getByRole('heading', { level: 3, name: `${EP15} Season Finale` })).toBeVisible()
      for (const view of ['thumbs', 'list']) {
        await setPref(page, 'upcoming.view', view)
        await page.goto(`${BASE}/#/upcoming`)
        await page.reload()
        await expect(page.getByText('Loading upcoming…')).toHaveCount(0)
        const tag = view === 'thumbs' ? '.m-utile-badge' : '.m-finale'
        await expect(page.locator(tag, { hasText: exact('Series Finale') })).toHaveCount(1)
        await expect(page.locator(tag, { hasText: exact('Season Finale') })).toHaveCount(1)
        await expect(page.getByRole('link', { name: /, Series Finale/ })).toHaveCount(1)
        await expect(page.getByRole('link', { name: /, Season Finale/ })).toHaveCount(1)
        await expect(page.getByRole('link', { name: /Midseason Finale/ })).toHaveCount(0)
      }
    } else {
      await setPref(page, 'tab', 'upcoming')
      await page.reload()
      await expect(page.getByRole('heading', { name: 'Upcoming', level: 1 })).toBeVisible()
      await expect(page.getByText('Loading upcoming…')).toHaveCount(0)
      await expect(page.locator('.upcoming-finale', { hasText: exact('Series Finale') })).toHaveCount(1)
      await expect(page.locator('.upcoming-finale', { hasText: exact('Season Finale') })).toHaveCount(1)
      await expect(page.locator('.upcoming-finale', { hasText: /Midseason/ })).toHaveCount(0)
      await expect(page.locator('button.upcoming-row', { hasText: 'Calendar fixture episode' })).toContainText('Series Finale')
    }
    await ctx.close()
  })
}

// ── T-E2: no overflow, non-vacuous ────────────────────────────────────────────────────────────────────────────────────

async function showPageChecks(page, theme, width) {
  const tags = page.locator(TAG[theme])
  await expect(page.locator(TAG[theme], { hasText: exact('Midseason Finale') })).toHaveCount(1)
  await expect(page.locator(TAG[theme], { hasText: exact('Season Finale') })).toHaveCount(1)
  await expect(tags).toHaveCount(2)
  for (const tag of await tags.all()) await expect(tag).toBeVisible()
  await fits(page, tags)
  if (theme === 'Classic' && width < 640) {
    // The phone grid: the info button stays on the first row beside the number and title; the tag sits under the title.
    for (const title of [EP12, EP15]) {
      const row = page.locator('.episode-row').filter({ has: page.getByText(title, { exact: true }) })
      const box = async selector => row.locator(selector).boundingBox()
      const [num, ttl, info, tag, right] = [await box('.ep-num'), await box('.ep-title'), await box('.btn-ep-info'), await box('.ep-finale'), await box('.ep-right')]
      expect(info.y).toBeLessThan(num.y + num.height)
      if (tag.y >= ttl.y + ttl.height - 0.5) expect(info.y).toBeLessThan(tag.y)
      expect(info.x).toBeGreaterThan(ttl.x)
      expect(right.y).toBeGreaterThanOrEqual(ttl.y + ttl.height - 0.5)
      expect(right.y).toBeGreaterThanOrEqual(tag.y + tag.height - 0.5)
    }
  }
}

async function upcomingChecks(page, theme) {
  if (theme === 'Classic') {
    await setPref(page, 'tab', 'upcoming')
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Upcoming', level: 1 })).toBeVisible()
    await expect(page.getByText('Loading upcoming…')).toHaveCount(0)
    for (const label of ['Series Finale', 'Season Finale']) await expect(page.locator('.upcoming-finale', { hasText: exact(label) })).toBeVisible()
    await expect(page.locator('.upcoming-finale')).toHaveCount(2)
    await fits(page, page.locator('.upcoming-finale'))
    return
  }
  for (const [view, tag] of [['thumbs', '.m-utile-badge'], ['list', '.m-finale']]) {
    await setPref(page, 'upcoming.view', view)
    await page.goto(`${BASE}/#/upcoming`)
    await page.reload()
    await expect(page.locator('main h1')).toHaveText('Upcoming')
    await expect(page.getByText('Loading upcoming…')).toHaveCount(0)
    const finales = page.locator(tag, { hasText: /^(Series|Season) Finale$/ })
    for (const label of ['Series Finale', 'Season Finale']) await expect(page.locator(tag, { hasText: exact(label) })).toBeVisible()
    await expect(finales).toHaveCount(2)
    await fits(page, finales)
  }
}

async function movieChecks(page, theme, touch) {
  const views = ['list', 'posters', 'small']
  for (const view of views) {
    await setPref(page, 'movies.view', view)
    if (theme === 'Classic') { await setPref(page, 'tab', 'movies'); await page.reload() }
    else { await page.goto(`${BASE}/#/movies`); await page.reload() }
    const scope = theme === 'Classic' ? page.locator('.movies-grid') : page.locator(view === 'list' ? 'ul.m-list' : 'ul.m-grid')
    await expect(scope.getByText(MISSING_MOVIE).or(scope.locator(`[aria-label="${MISSING_MOVIE}"]`)).first()).toBeAttached()
    const search = scope.getByRole('button', { name: 'Search', exact: true })
    const download = scope.getByRole('button', { name: 'Download', exact: true })
    if (theme === 'Modern' && touch && view !== 'list') {
      // Touch screens get no hover overlay on the Modern poster grids (the overlay is covered by T-E3 with a mouse).
      await expect(scope.locator('li.m-tilewrap')).toHaveCount(4)
      await expect(search).toHaveCount(0)
      await expect(download).toHaveCount(0)
      await fits(page)
      continue
    }
    await expect(search).toHaveCount(3)
    await expect(download).toHaveCount(1)
    for (const button of await search.all()) await expect(button).toBeVisible()
    await fits(page, search)
  }
  if (theme === 'Modern') {
    await page.goto(`${BASE}/#/movies/35`)
    await expect(page.locator('main h1')).toHaveText(MOVIE35)
    const search = page.locator('main').getByRole('button', { name: 'Search', exact: true })
    await expect(search).toHaveCount(1)
    await expect(page.locator('main').getByRole('button', { name: 'Download', exact: true })).toHaveCount(0)
    await expect(search).toBeVisible()
    await fits(page, search)
  }
}

for (const width of [305, 320, 377, 461, 1280]) {
  for (const theme of ['Modern', 'Classic']) {
    test(`T-E2 ${theme} at ${width}px: the finale tags and Search buttons show and fit (show page, Upcoming, movies)`, async ({ browser }) => {
      const touch = width < 640
      const ctx = await newContext(browser, { width, touch, classic: theme === 'Classic' })
      const page = await ctx.newPage()
      await SHOW_PAGE[theme](page)
      await showPageChecks(page, theme, width)
      await upcomingChecks(page, theme)
      await movieChecks(page, theme, touch)
      await ctx.close()
    })
  }
}

// ── T-E3: movie Search ────────────────────────────────────────────────────────────────────────────────────────────────

const isCommand = service => req => req.method() === 'POST' && new URL(req.url()).pathname === `/api/${service}/command`

async function pressMovieSearch(page, request, button) {
  await request.post('/__fixture/reset-requests')
  const sent = page.waitForRequest(isCommand('radarr'))
  await button.click()
  expect((await sent).postDataJSON()).toEqual({ name: 'MoviesSearch', movieIds: [35] })
  expect((await sent).headers()['x-arrview-source']).toBeUndefined()
  await expect(page.getByText(`Searching for "${MOVIE35}"`).first()).toBeVisible()
  await expect.poll(async () => (await log(request)).filter(r => r.method !== 'GET').map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v3/command'])
}

test('T-E3 Modern: Search on the downloaded movie (page, list row and the small-poster overlay) sends MoviesSearch', async ({ browser, request }) => {
  const ctx = await newContext(browser)
  const page = await ctx.newPage()
  await page.goto(`${BASE}/#/movies/35`)
  await expect(page.locator('main h1')).toHaveText(MOVIE35)
  await pressMovieSearch(page, request, page.locator('main').getByRole('button', { name: 'Search', exact: true }))
  await setPref(page, 'movies.view', 'list')
  await page.goto(`${BASE}/#/movies`)
  await page.reload()
  await pressMovieSearch(page, request, page.locator('li.m-row', { hasText: MOVIE35 }).getByRole('button', { name: 'Search', exact: true }))
  await setPref(page, 'movies.view', 'small')
  await page.reload()
  const tile = page.locator('li.m-tilewrap').filter({ has: page.locator(`a[aria-label="${MOVIE35}"]`) })
  await tile.hover()
  const icon = tile.getByRole('button', { name: 'Search', exact: true })
  await expect(icon).toHaveAttribute('title', 'Search')
  expect((await icon.textContent()).trim()).toBe('')
  await pressMovieSearch(page, request, icon)
  await ctx.close()
})

test('T-E3 Classic: Search on the downloaded movie in the list sends MoviesSearch', async ({ browser, request }) => {
  const ctx = await newContext(browser, { classic: true })
  const page = await ctx.newPage()
  await page.goto(BASE)
  await setPref(page, 'movies.view', 'list')
  await setPref(page, 'tab', 'movies')
  await page.reload()
  const card = page.locator('.movie-card', { hasText: MOVIE35 })
  await expect(card).toBeVisible()
  await expect(card.getByRole('button', { name: 'Download', exact: true })).toHaveCount(0)
  await pressMovieSearch(page, request, card.getByRole('button', { name: 'Search', exact: true }))
  await ctx.close()
})

// ── T-E4: episode Search and Interactive search ───────────────────────────────────────────────────────────────────────

for (const theme of ['Modern', 'Classic']) {
  test(`T-E4 ${theme}: a downloaded episode's Search sends EpisodeSearch and its Interactive search opens the releases`, async ({ browser, request }) => {
    const ctx = await newContext(browser, { classic: theme === 'Classic' })
    const page = await ctx.newPage()
    await SHOW_PAGE[theme](page)
    const row = episodeRow(page, theme, EP11)
    await request.post('/__fixture/reset-requests')
    const sent = page.waitForRequest(isCommand('sonarr'))
    await row.getByRole('button', { name: 'Search', exact: true }).click()
    expect((await sent).postDataJSON()).toEqual({ name: 'EpisodeSearch', episodeIds: [11] })
    expect((await sent).headers()['x-arrview-source']).toBeUndefined()
    await expect(page.getByText('Episode search queued…').first()).toBeVisible()
    await row.getByRole('button', { name: 'Interactive search — pick a release manually' }).click()
    await expect(page.getByRole('dialog').getByText('Fixture.Show.S01E02.1080p.Long.Release.Name')).toBeVisible()
    expect((await log(request)).filter(r => r.method === 'DELETE' || r.method === 'PUT')).toEqual([])
    await ctx.close()
  })
}

// ── T-E5, T-E6: the double episode ────────────────────────────────────────────────────────────────────────────────────

function watch(page) {
  const seen = { listTokens: [], monitor: [] }
  page.on('response', response => {
    if (response.request().method() === 'GET' && EPISODES_LIST.test(new URL(response.url()).pathname)) seen.listTokens.push(response.headers()['x-arrview-source'] ?? null)
  })
  page.on('request', req => {
    if (req.method() === 'PUT' && new URL(req.url()).pathname === '/api/sonarr/episode/monitor') seen.monitor.push({ body: req.postDataJSON(), source: req.headers()['x-arrview-source'] ?? null })
  })
  return seen
}
const destructive = async request => (await log(request)).filter(r => r.method === 'DELETE' || r.method === 'PUT').map(r => `${r.method} ${r.path}`)

for (const theme of ['Modern', 'Classic']) {
  test(`T-E5 ${theme}: deleting one half of a double episode names the other, deletes the file once and unmonitors both`, async ({ browser, request }) => {
    const ctx = await newContext(browser, { classic: theme === 'Classic' })
    const page = await ctx.newPage()
    const seen = watch(page)
    await SHOW_PAGE[theme](page)
    await request.post('/__fixture/reset-requests')
    await page.getByRole('button', { name: `Delete and unmonitor ${EP14}`, exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText(`The same file holds “${EP15}” (S01E05), so it is unmonitored too.`)
    await dialog.getByRole('button', { name: 'Delete and Unmonitor', exact: true }).click()
    await expect(page.getByText('Episode file deleted and its 2 episodes unmonitored').first()).toBeVisible()
    await expect.poll(() => destructive(request)).toEqual(['DELETE /api/v3/episodefile/501', 'PUT /api/v3/episode/monitor'])
    expect(seen.monitor).toHaveLength(1)
    expect(seen.monitor[0].body).toEqual({ episodeIds: [14, 15], monitored: false })
    expect(seen.listTokens.length).toBeGreaterThan(0)
    expect(seen.monitor[0].source).toBe(seen.listTokens[0])
    await expect(page.getByText(/Delete failed/)).toHaveCount(0)
    await ctx.close()
  })

  test(`T-E6 ${theme}: a season delete over a double episode deletes each file once and unmonitors every episode`, async ({ browser, request }) => {
    const ctx = await newContext(browser, { classic: theme === 'Classic' })
    const page = await ctx.newPage()
    const seen = watch(page)
    await SHOW_PAGE[theme](page)
    await request.post('/__fixture/reset-requests')
    await page.getByRole('button', { name: 'Delete downloaded files in Season 1', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete and Unmonitor', exact: true }).click()
    await expect(page.getByText('Season 1: files deleted and episodes unmonitored in Sonarr').first()).toBeVisible()
    // The two DELETEs run in parallel, so their order at the upstream is not fixed.
    await expect.poll(async () => (await destructive(request)).sort()).toEqual(['DELETE /api/v3/episodefile/101', 'DELETE /api/v3/episodefile/501', 'PUT /api/v3/episode/monitor'])
    expect(seen.monitor.map(call => call.body)).toEqual([{ episodeIds: [11, 14, 15], monitored: false }])
    await expect(page.getByText(/Some deletes failed|Delete failed/)).toHaveCount(0)
    await ctx.close()
  })
}
