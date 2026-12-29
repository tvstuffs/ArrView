import { useMemo } from 'react'
import { useCommandPolling } from './useCommandPolling'
import { checkedFetch, deleteAndUnmonitor, deleteMovieAndUnmonitor } from '../actions'
import { isMovieMissing } from '../media'
import { apiFetch } from '../api'
import { SOURCE_CHANGED, sourceHeader, sourceOf } from '../source'

const post = (url, body) => apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

// Search and removal actions (and their toast wording) shared by the Classic and Modern layouts.
export function useMediaActions(onToast) {
  const pollCommand = useCommandPolling()
  // D212: a refusal because the connection changed is also toasted, so the message stays when the reload removes the show or
  // movie and with it the sheet. Other errors stay in the sheet only, as before.
  const refusedToast = (prefix, error) => { if (error?.code === SOURCE_CHANGED) onToast(`${prefix}${error.message}`, 'error') }
  return useMemo(() => ({
    async searchSeries(show) {
      try {
        const r = await post('/api/sonarr/command', { name: 'SeriesSearch', seriesId: show.id })
        const data = await r.json()
        if (data.error) throw new Error(data.error)
        onToast(`Searching all missing episodes of "${show.title}"…`, 'info')
        pollCommand(data.id, (status, result) => {
          if (status === 'completed' && result === 'successful') {
            onToast(`Search complete for "${show.title}" — check downloads`, 'success')
          } else if (status === 'completed' && result === 'skipped') {
            onToast(`Search skipped for "${show.title}" (no indexer results)`, 'info')
          } else if (status === 'failed' || result === 'unsuccessful') {
            onToast(`Search failed for "${show.title}"`, 'error')
          } else if (status === 'timeout') {
            onToast(`"${show.title}" search is taking a while — check Sonarr`, 'info')
          }
        })
      } catch (e) {
        onToast(`Search failed: ${e.message}`, 'error')
      }
    },
    async searchEpisode(episodeId) {
      try {
        const r = await post('/api/sonarr/command', { name: 'EpisodeSearch', episodeIds: [episodeId] })
        const data = await r.json()
        if (data.error) throw new Error(data.error)
        onToast('Episode search queued…', 'info')
        pollCommand(data.id, (status, result) => {
          if (status === 'completed' && result === 'successful') {
            onToast('Episode search completed — check downloads', 'success')
          } else if (status === 'completed' && result === 'skipped') {
            onToast('Episode search skipped (no indexers returned results)', 'info')
          } else if (status === 'failed' || result === 'unsuccessful') {
            onToast('Episode search failed — no results found', 'error')
          } else if (status === 'timeout') {
            onToast('Episode search is taking a while — check Sonarr for status', 'info')
          }
        })
      } catch (e) {
        onToast(`Search failed: ${e.message}`, 'error')
      }
    },
    // `wholeSeasonOf` is the series id when the whole season is wanted (seasonSearchPlan): Sonarr's own season search, which can
    // take a season pack. Otherwise the episodes are searched one by one.
    async searchSeason(sn, ids, wholeSeasonOf = null) {
      if (!ids.length) return
      try {
        const r = await post('/api/sonarr/command', wholeSeasonOf === null
          ? { name: 'EpisodeSearch', episodeIds: ids } : { name: 'SeasonSearch', seriesId: wholeSeasonOf, seasonNumber: sn })
        const data = await r.json()
        if (data.error) throw new Error(data.error)
        onToast(`Searching ${ids.length} missing episodes in S${sn}…`, 'info')
        pollCommand(data.id, (status, result) => {
          if (status === 'completed' && result === 'successful') {
            onToast(`S${sn} search complete — check downloads`, 'success')
          } else if (status === 'failed' || result === 'unsuccessful') {
            onToast(`S${sn} search failed — no results found`, 'error')
          } else if (status === 'timeout') {
            onToast(`S${sn} search is taking a while — check Sonarr`, 'info')
          }
        })
      } catch (e) {
        onToast(`Failed: ${e.message}`, 'error')
      }
    },
    // `show`: the show the season sheet named; its token must match the episodes' (D212).
    async deleteSeasonFiles(sn, episodes, show = null) {
      const eps = (episodes || []).filter(e => e.seasonNumber === sn && e.hasFile)
      if (!eps.length) throw new Error('No downloaded files remain. Check episode monitoring in Sonarr.')
      try { await deleteAndUnmonitor(eps, show ? [show] : []) }
      catch (error) { refusedToast('Delete failed: ', error); throw error }
      onToast(`Season ${sn}: files deleted and episodes unmonitored in Sonarr`, 'info')
    },
    // `sharing`: the other episodes in the same file, as the sheet captured them (a double episode).
    async deleteEpisode(ep, sharing = []) {
      const all = [ep, ...(sharing || [])]
      try { await deleteAndUnmonitor(all) }
      catch (error) { onToast(`Delete failed: ${error.message}`, 'error'); throw error }
      onToast(all.length > 1 ? `Episode file deleted and its ${all.length} episodes unmonitored` : 'Episode deleted and unmonitored', 'info')
    },
    async removeSeries(show, deleteFiles) {
      try { await checkedFetch(`/api/sonarr/series/${show.id}?deleteFiles=${deleteFiles}`, { method: 'DELETE', headers: sourceHeader(sourceOf(show)) }) }
      catch (error) { refusedToast('Remove failed: ', error); throw error }
      onToast(`“${show.title}” removed from Sonarr${deleteFiles ? ' and files deleted' : '; files kept'}`, 'info')
    },
    async searchMovie(movie) {
      try {
        const r = await post('/api/radarr/command', { name: 'MoviesSearch', movieIds: [movie.id] })
        const data = await r.json()
        if (!r.ok || data.error) throw new Error(data.error)
        onToast(`Searching for "${movie.title}"`, 'success')
      } catch (e) {
        onToast(`Search failed: ${e.message}`, 'error')
      }
    },
    async downloadAllMissing(movies) {
      const missing = movies.filter(isMovieMissing)
      if (!missing.length) return
      try {
        await checkedFetch('/api/radarr/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'MoviesSearch', movieIds: missing.map(m => m.id) }),
        })
        onToast(`Searching for ${missing.length} missing movies`, 'success')
      } catch (e) {
        onToast(`Failed: ${e.message}`, 'error')
      }
    },
    async unmonitorMovie(movie) {
      try { await deleteMovieAndUnmonitor(movie) }
      catch (error) { refusedToast('Delete failed: ', error); throw error }
      onToast('Movie deleted and unmonitored', 'success')
    },
    async removeMovie(movie) {
      try { await checkedFetch(`/api/radarr/movie/${movie.id}?deleteFiles=true`, { method: 'DELETE', headers: sourceHeader(sourceOf(movie)) }) }
      catch (error) { refusedToast('Remove failed: ', error); throw error }
      onToast('Movie removed from Radarr', 'success')
    },
  }), [onToast, pollCommand])
}
