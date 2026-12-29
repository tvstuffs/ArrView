const { test, expect } = require('@playwright/test')
const { seedClassic } = require('./classic.cjs')

// D212: a delete or unmonitor reaches only the Sonarr its list came from. The browser keeps the X-ArrView-Source token of the
// episodes list it loaded and sends it back; after the fixture switches Sonarr's key, the server refuses with 409
// source_changed and nothing is sent upstream. The service worker is blocked so the page sees its own requests' headers.
test.use({ serviceWorkers: 'block' })
const SHOW = 'Fixture Show with a long title'
const EPISODE = 'Downloaded episode with a long descriptive title'
const MESSAGE = "Sonarr's connection changed after this list was loaded, so nothing was changed. Reload and try again."
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/
const EPISODES_LIST = /\/api\/sonarr\/series\/1\/episodes(\?|$)/

test.afterEach(async ({ request }) => { await request.post('/__fixture/source', { data: { reset: true } }) })

// The token on every episodes list answer the page receives, newest last.
function listTokens(page) {
  const tokens = []
  page.on('response', response => {
    if (response.request().method() === 'GET' && EPISODES_LIST.test(new URL(response.url()).pathname + new URL(response.url()).search)) {
      tokens.push(response.headers()['x-arrview-source'] ?? null)
    }
  })
  return tokens
}
// The delete and monitor requests the page sends, with the token header each one carries.
function guardedRequests(page) {
  const sent = []
  page.on('request', request => {
    const { pathname } = new URL(request.url())
    if (/^\/api\/sonarr\/(episodefile\/\d+|episode\/monitor)$/.test(pathname)) {
      sent.push({ method: request.method(), path: pathname, source: request.headers()['x-arrview-source'] ?? null })
    }
  })
  return sent
}

const THEMES = {
  Modern: async page => {
    await page.goto('/#/shows/1')
    await expect(page.locator('main h1')).toHaveText(SHOW)
  },
  Classic: async page => {
    await seedClassic(page)
    await page.goto('/')
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Shows', exact: true }).click()
    await page.getByRole('button', { name: `Episodes for ${SHOW}` }).click()
    await page.getByRole('button', { name: 'Season 1', exact: true }).click()
  },
}

for (const [theme, openShow] of Object.entries(THEMES)) {
  test(`${theme}: the episode delete sends the token of the episodes list it came from, and goes through`, async ({ page, request }) => {
    const tokens = listTokens(page)
    const sent = guardedRequests(page)
    const loaded = page.waitForResponse(response => response.request().method() === 'GET' && EPISODES_LIST.test(new URL(response.url()).pathname))
    await openShow(page)
    const listToken = (await loaded).headers()['x-arrview-source'] ?? null
    expect(listToken).toMatch(TOKEN)
    await expect(page.getByText(EPISODE, { exact: true })).toBeVisible()
    await request.post('/__fixture/reset-requests')
    await page.getByRole('button', { name: `Delete and unmonitor ${EPISODE}` }).click()
    await page.getByRole('button', { name: 'Delete and Unmonitor', exact: true }).click()
    await expect.poll(() => sent.map(call => `${call.method} ${call.path}`)).toEqual(['DELETE /api/sonarr/episodefile/101', 'PUT /api/sonarr/episode/monitor'])
    expect(tokens.every(token => token === listToken)).toBe(true)
    expect(sent.map(call => call.source)).toEqual([listToken, listToken])
    await expect.poll(async () => (await (await request.get('/__fixture/requests')).json())
      .filter(r => r.method !== 'GET').map(r => `${r.method} ${r.path}`)).toEqual(['DELETE /api/v3/episodefile/101', 'PUT /api/v3/episode/monitor'])
  })

  test(`${theme}: after Sonarr's connection changes, the delete is refused, nothing is sent upstream, and the list reloads`, async ({ page, request }) => {
    const sent = guardedRequests(page)
    await openShow(page)
    await expect(page.getByText(EPISODE, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: `Delete and unmonitor ${EPISODE}` }).click()
    const confirmButton = page.getByRole('button', { name: 'Delete and Unmonitor', exact: true })
    await expect(confirmButton).toBeVisible()
    expect((await request.post('/__fixture/source', { data: { service: 'sonarr', apikey: 'fixture-other-key' } })).status()).toBe(204)
    await request.post('/__fixture/reset-requests')
    await confirmButton.click()
    await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(MESSAGE)
    const log = async () => (await (await request.get('/__fixture/requests')).json())
    await expect.poll(async () => (await log()).some(r => r.method === 'GET' && r.path === '/api/v3/episode')).toBe(true)
    expect((await log()).filter(r => r.method === 'DELETE' || r.method === 'PUT')).toEqual([])
    expect(sent.map(call => `${call.method} ${call.path}`)).toEqual(['DELETE /api/sonarr/episodefile/101'])
    expect(sent[0].source).toMatch(TOKEN)
  })
}

// Rework 1 (maintainer, 2026-12-29): an open delete or remove sheet acts only on what it showed when it opened. The page clock
// is installed so the list re-reads on its own poll timer (fast-forwarded) after the switch, before the press.
const MOVIE = 'Fixture Movie with a long descriptive title'
const RADARR_MESSAGE = "Radarr's connection changed after this list was loaded, so nothing was changed. Reload and try again."
const SHEET_CASES = [
  { name: 'Modern episode sheet', service: 'sonarr', poll: 15000, list: EPISODES_LIST, open: THEMES.Modern,
    button: `Delete and unmonitor ${EPISODE}`, action: 'Delete and Unmonitor', sent: 'DELETE /api/sonarr/episodefile/101', message: MESSAGE },
  { name: 'Classic episode sheet', service: 'sonarr', poll: 15000, list: EPISODES_LIST, open: THEMES.Classic,
    button: `Delete and unmonitor ${EPISODE}`, action: 'Delete and Unmonitor', sent: 'DELETE /api/sonarr/episodefile/101', message: MESSAGE },
  { name: 'Classic remove-series sheet', service: 'sonarr', poll: 30000, list: /\/api\/sonarr\/series$/,
    open: async page => {
      await seedClassic(page)
      await page.goto('/')
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Shows', exact: true }).click()
    },
    button: `Remove ${SHOW} from Sonarr`, action: 'Remove from Sonarr — Keep Files', sent: 'DELETE /api/sonarr/series/1', message: MESSAGE },
  { name: 'Modern movie sheet (Delete and Remove)', service: 'radarr', poll: 60000, list: /\/api\/radarr\/movies$/,
    open: async page => {
      await page.goto('/#/movies/2')
      await expect(page.locator('main h1')).toHaveText(MOVIE)
    },
    button: 'Delete…', action: 'Delete and Remove from Radarr', sent: 'DELETE /api/radarr/movie/2', message: RADARR_MESSAGE },
]

for (const sheet of SHEET_CASES) {
  test(`${sheet.name}: the list re-reads on its own timer from the new connection; the press is refused, nothing is sent upstream, the sheet is unchanged and only Cancel is left`, async ({ page, request }) => {
    const sent = []
    page.on('request', req => {
      const { pathname } = new URL(req.url())
      if (req.method() === 'DELETE' || req.method() === 'PUT') sent.push({ step: `${req.method()} ${pathname}`, source: req.headers()['x-arrview-source'] ?? null })
    })
    const tokens = []
    page.on('response', response => {
      if (response.request().method() === 'GET' && sheet.list.test(new URL(response.url()).pathname)) tokens.push(response.headers()['x-arrview-source'] ?? null)
    })
    await page.clock.install()
    await sheet.open(page)
    const opener = page.getByRole('button', { name: sheet.button, exact: true })
    await expect(opener).toBeVisible()
    await expect.poll(() => tokens.length).toBeGreaterThan(0)
    const first = tokens.at(-1)
    expect(first).toMatch(TOKEN)
    await opener.click()
    const dialog = page.getByRole('dialog')
    const confirmButton = dialog.getByRole('button', { name: sheet.action, exact: true })
    await expect(confirmButton).toBeVisible()
    const title = await dialog.locator('.sheet-header h2').textContent()
    // The sheet's own text (the refusal adds a second paragraph, the alert).
    const description = dialog.locator('.confirm-body > p:not([role="alert"])')
    const text = await description.textContent()

    expect((await request.post('/__fixture/source', { data: { service: sheet.service, apikey: 'fixture-other-key' } })).status()).toBe(204)
    const reread = page.waitForResponse(response => response.request().method() === 'GET' && sheet.list.test(new URL(response.url()).pathname)
      && (response.headers()['x-arrview-source'] ?? null) !== first)
    await page.clock.fastForward(sheet.poll)
    const newer = (await reread).headers()['x-arrview-source'] ?? null
    expect(newer).toMatch(TOKEN)
    expect(newer).not.toBe(first)
    await expect(dialog.locator('.sheet-header h2')).toHaveText(title)
    await expect(description).toHaveText(text)

    await request.post('/__fixture/reset-requests')
    await confirmButton.click()
    await expect(dialog.getByRole('alert')).toHaveText(sheet.message)
    await expect(dialog.locator('.confirm-body button')).toHaveText(['Cancel'])
    await expect(dialog.locator('.sheet-header h2')).toHaveText(title)
    await expect(description).toHaveText(text)
    const log = async () => (await (await request.get('/__fixture/requests')).json())
    expect((await log()).filter(r => r.method === 'DELETE' || r.method === 'PUT')).toEqual([])
    expect(sent).toEqual([{ step: sheet.sent, source: first }])
  })
}
