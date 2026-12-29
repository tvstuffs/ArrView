// D212: which Sonarr or Radarr connection a list came from. The server marks every successful Sonarr and Radarr answer with
// X-ArrView-Source; the app keeps that token on each item of the list it loaded and sends it back on every delete and monitor
// call made with those items' ids. When the connection has changed since, the server refuses with 409 source_changed and
// nothing is sent to Sonarr or Radarr. There is no "current" token here: each item carries the token of its own response.
export const SOURCE_HEADER = 'X-ArrView-Source'
export const SOURCE_CHANGED = 'source_changed'
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/
const SOURCE = Symbol('arrview.source')
const NAMES = { sonarr: 'Sonarr', radarr: 'Radarr' }

// The response's token, or null (no header, a malformed one, or a stand-in response without headers).
export function readSource(response) {
  const value = response?.headers?.get?.(SOURCE_HEADER)
  return typeof value === 'string' && TOKEN.test(value) ? value : null
}

// Stores the token on each plain-object item of a list (an enumerable symbol: a spread copies it, JSON ignores it). An item
// that already carries a token, or a frozen one (a capture), is never re-tagged.
export function tagSource(data, token) {
  if (Array.isArray(data) && typeof token === 'string') {
    for (const item of data) {
      if (item && typeof item === 'object' && !Array.isArray(item) && Object.isExtensible(item) && sourceOf(item) === null) item[SOURCE] = token
    }
  }
  return data
}

export const sourceOf = item => (item && typeof item === 'object' && typeof item[SOURCE] === 'string' ? item[SOURCE] : null)

// A frozen copy of an item as it is now, its token included: what an open delete or remove sheet acts on and shows.
export function capture(item) {
  if (!item || typeof item !== 'object') return item
  const copy = { ...item }
  if (copy.movieFile && typeof copy.movieFile === 'object') copy.movieFile = Object.freeze({ ...copy.movieFile })
  return Object.freeze(copy)
}
export const sourceHeader = token => (typeof token === 'string' ? { [SOURCE_HEADER]: token } : {})

export const sourceChangedMessage = service =>
  `${NAMES[service]}'s connection changed after this list was loaded, so nothing was changed. Reload and try again.`
export const sourceChangedError = service => Object.assign(new Error(sourceChangedMessage(service)), { code: SOURCE_CHANGED })

// The one token all the items share; null when none has one. Items from two connections throw source_changed. Pure: the
// caller announces.
export function commonSource(items, service) {
  let token = null
  for (const item of items || []) {
    const own = sourceOf(item)
    if (own === null) continue
    if (token === null) token = own
    else if (own !== token) throw sourceChangedError(service)
  }
  return token
}

// A refusal makes the lists of that service load again (ServerEventsProvider passes it on as a server event with no data).
const listeners = new Set()
export function onSourceChanged(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function announceSourceChanged(service) {
  for (const listener of [...listeners]) listener(service)
}
