import { apiFetch } from './api'
import { SOURCE_CHANGED, announceSourceChanged, commonSource, sourceHeader, sourceOf } from './source'

const serviceOf = url => (String(url).startsWith('/api/sonarr/') ? 'sonarr' : String(url).startsWith('/api/radarr/') ? 'radarr' : null)

export async function checkedFetch(url, options) {
  const response = await apiFetch(url, options)
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data.error) {
    const error = new Error(data.error || `Request failed (${response.status})`)
    error.status = response.status
    if (typeof data.code === 'string') error.code = data.code
    // D212: the connection changed since the list was loaded; the lists of that service load again (once per refused answer).
    const service = serviceOf(url)
    if (error.code === SOURCE_CHANGED && service) announceSourceChanged(service)
    throw error
  }
  return data
}

// A source_changed error whose message is the server's, with only what is known to have happened added after it.
const refusal = (cause, message) => Object.assign(new Error(message), { code: SOURCE_CHANGED, ...(cause.status ? { status: cause.status } : {}) })

// The episode file id, when it is one (a safe integer above 0); otherwise null.
export const episodeFileIdOf = ep => (Number.isSafeInteger(ep?.episodeFileId) && ep.episodeFileId > 0 ? ep.episodeFileId : null)

// The episodes grouped by the file they are in, in order of first appearance. A double episode (two episodes in one file)
// is one group; an episode without a file id is a group of its own.
function byFile(episodes) {
  const groups = []
  const known = new Map()
  for (const ep of episodes) {
    const id = episodeFileIdOf(ep)
    if (id !== null && known.has(id)) { known.get(id).episodes.push(ep); continue }
    const group = { fileId: ep.episodeFileId, episodes: [ep] }
    groups.push(group)
    if (id !== null) known.set(id, group)
  }
  return groups
}

// `context`: other items the action was shown with (a season sheet's show). Their tokens must match the episodes' too, or
// nothing is sent (one list re-read before the other).
// Each file is deleted once, and every episode that shared a deleted file is unmonitored; counts in messages count files.
export async function deleteAndUnmonitor(episodes, context = []) {
  // One token for every step, taken before the first request: the token of the list these episodes came from.
  let token
  try { commonSource([...context, ...episodes], 'sonarr'); token = commonSource(episodes, 'sonarr') }
  catch (error) { announceSourceChanged('sonarr'); throw error }
  const groups = byFile(episodes)
  // Complete deletes first; if some fail, report partial progress and never claim success.
  const results = await Promise.allSettled(groups.map(group => checkedFetch(`/api/sonarr/episodefile/${group.fileId}`, { method: 'DELETE', headers: sourceHeader(token) })))
  const deleted = groups.filter((_, i) => results[i].status === 'fulfilled')
  const refused = results.find(result => result.status === 'rejected' && result.reason?.code === SOURCE_CHANGED)
  if (refused) {
    const { message } = refused.reason
    throw refusal(refused.reason, deleted.length
      ? `${message} ${deleted.length} of ${groups.length} files were deleted before the change; the unmonitor step was not sent.` : message)
  }
  if (deleted.length) {
    const gone = new Set(deleted.flatMap(group => group.episodes))
    const episodeIds = [...new Set(episodes.filter(ep => gone.has(ep)).map(ep => ep.id))]
    try {
      await checkedFetch('/api/sonarr/episode/monitor', { method: 'PUT', headers: { 'Content-Type': 'application/json', ...sourceHeader(token) },
        body: JSON.stringify({ episodeIds, monitored: false }) })
    } catch (error) {
      if (error.code === SOURCE_CHANGED) {
        const done = groups.length === 1 ? 'The file was deleted' : `${deleted.length} of ${groups.length} files were deleted`
        throw refusal(error, `${error.message} ${done}; the unmonitor step was refused.`)
      }
      throw new Error('Files were deleted, but Sonarr could not unmonitor the episodes. Check monitoring in Sonarr before retrying.')
    }
  }
  if (deleted.length !== groups.length) throw new Error(`${deleted.length} of ${groups.length} files deleted and unmonitored. Some deletes failed; close this sheet to refresh before retrying.`)
}

export async function deleteMovieAndUnmonitor(movie) {
  const token = sourceOf(movie)
  const fileId = movie.movieFile?.id || movie.movieFileId
  if (movie.hasFile && !fileId) throw new Error('Movie file details are unavailable. Refresh before deleting.')
  if (movie.hasFile) await checkedFetch(`/api/radarr/moviefile/${fileId}`, { method: 'DELETE', headers: sourceHeader(token) })
  try {
    await checkedFetch('/api/radarr/movie/monitor', { method: 'PUT', headers: { 'Content-Type': 'application/json', ...sourceHeader(token) },
      body: JSON.stringify({ movieIds: [movie.id], monitored: false }) })
  } catch (error) {
    if (error.code === SOURCE_CHANGED) {
      // Without a file only this step was sent, so nothing was deleted and nothing is claimed.
      throw movie.hasFile ? refusal(error, `${error.message} The file was deleted; the unmonitor step was refused.`) : error
    }
    throw new Error('The file was deleted or was already absent, but Radarr could not unmonitor the movie. Close to refresh and check monitoring before retrying.')
  }
}
