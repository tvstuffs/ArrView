import React from 'react'
import { test, expect, vi, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import ConfigPage from '../../src/components/ConfigPage'

// Settings points people to the ArrView Discord, as the README's Help and community section does: a card after Add to Home
// Screen, above Save, whose link opens the invite in a new tab. Modern and Classic show Settings with a Back button, the first
// run without one; the card is on both. The invite lives in src/community.js (tests/docs.test.js holds the docs to it).

const reply = data => ({ ok: true, status: 200, json: async () => data })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const INVITE = /^https:\/\/discord\.gg\/[A-Za-z0-9-]+$/
const config = { envManaged: { sonarr: false, radarr: false, sabnzbd: false, nzbhydra: false } }

async function card(props) {
  vi.stubGlobal('fetch', vi.fn(async () => reply({ version: '2.0' })))
  render(<ConfigPage initialConfig={config} onSave={() => {}} {...props} />)
  return screen.findByRole('region', { name: 'Help and community' })
}

for (const [label, props] of [['Settings (Modern and Classic)', { onBack: () => {} }], ['the first run', {}]]) {
  test(`${label}: Help and community follows Add to Home Screen, above Save, with the ArrView Discord in a new tab`, async () => {
    const help = await card(props)
    expect(within(help).getByText('Questions, ideas or something not working? Ask in the ArrView Discord.')).toBeVisible()
    const link = within(help).getByRole('link', { name: 'Join the ArrView Discord' })
    expect(link.getAttribute('href')).toMatch(INVITE)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    const install = screen.getByRole('region', { name: /Home Screen/ })
    expect(install.compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(help.compareDocumentPosition(screen.getByRole('button', { name: 'Save' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
}

test('the link is the invite kept in src/community.js', async () => {
  const { DISCORD_URL } = await import('../../src/community')
  expect(DISCORD_URL).toMatch(INVITE)
  const help = await card({ onBack: () => {} })
  expect(within(help).getByRole('link', { name: 'Join the ArrView Discord' })).toHaveAttribute('href', DISCORD_URL)
})
