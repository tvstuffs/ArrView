// D225: Sonarr 4 marks an episode that ends a series, a season or half a season with `finaleType` ('series', 'season' or
// 'midseason'); Sonarr 3 sends none. Only those three values are known (whatever their case); anything else, including names
// every object inherits ('constructor', '__proto__', 'toString' ...), shows nothing.
export const FINALE_LABELS = Object.freeze({ series: 'Series Finale', season: 'Season Finale', midseason: 'Midseason Finale' })
const ORDER = ['series', 'season', 'midseason']

const finaleKey = type => {
  if (typeof type !== 'string') return null
  const key = type.toLowerCase()
  return Object.prototype.hasOwnProperty.call(FINALE_LABELS, key) ? key : null
}

export function finaleLabel(type) {
  const key = finaleKey(type)
  return key === null ? null : FINALE_LABELS[key]
}

// The highest finale among the episodes (series, then season, then midseason) as its lower-case key, or null.
export function highestFinale(episodes) {
  const keys = new Set((episodes || []).map(ep => finaleKey(ep?.finaleType)))
  return ORDER.find(key => keys.has(key)) ?? null
}
