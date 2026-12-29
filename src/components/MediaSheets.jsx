import { useState } from 'react'
import ConfirmSheet from './ConfirmSheet'
import { capture } from '../source'
import { episodeFileIdOf } from '../actions'

// Confirmation sheets shared by the Classic and Modern layouts (wording must not drift between them).
// D212: each sheet captures, when it opens, the items it acts on (ids, file ids, the token of the list they came from and the
// names it shows). Its title and text come from that capture and its actions are given only that capture, so a list that
// re-reads while the sheet is open (a timer, a server event, the reload after a refusal) changes neither.
const useCapture = make => useState(make)[0]

export function RemoveSeriesSheet({ show, onRemove, onClose }) {
  const held = useCapture(() => capture(show))
  return <ConfirmSheet title="Remove series from Sonarr?"
    description={`“${held.title}” will leave Sonarr. Choose whether to keep its files or delete them from disk.`}
    actions={[{ label: 'Remove from Sonarr — Keep Files', run: () => onRemove(held, false) },
      { label: 'Delete and Remove from Sonarr', run: () => onRemove(held, true) }]}
    onClose={onClose} />
}

// The show and that season's episodes as they were when the sheet opened.
export function SeasonDeleteSheet({ show, season, episodes, onDelete, onClose }) {
  const held = useCapture(() => ({
    show: capture(show),
    episodes: Object.freeze((episodes || []).filter(ep => ep.seasonNumber === season).map(capture)),
  }))
  return <ConfirmSheet title={`Delete Season ${season} files?`}
    description={`Delete downloaded Season ${season} files of “${held.show.title}” and unmonitor those episodes in Sonarr. The series stays in your library.`}
    actions={[{ label: 'Delete and Unmonitor', run: () => onDelete(season, held.episodes, held.show) }]}
    onClose={onClose} />
}

const pad = n => String(n).padStart(2, '0')
const listed = items => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0])

// `episodes`: the list the row or page holds. The other episodes in the same file (a double episode) are captured with the
// episode when the sheet opens, named in its text, and deleted and unmonitored with it.
export function EpisodeDeleteSheet({ ep, episodes = [], onDelete, onClose }) {
  const held = useCapture(() => {
    const fileId = episodeFileIdOf(ep)
    const others = fileId === null ? [] : (episodes || [])
      .filter(other => other && other.id !== ep.id && other.hasFile && episodeFileIdOf(other) === fileId)
      .sort((a, b) => (a.seasonNumber - b.seasonNumber) || (a.episodeNumber - b.episodeNumber))
    return { ep: capture(ep), sharing: Object.freeze(others.map(capture)) }
  })
  const names = held.sharing.map(other => `“${other.title}” (S${pad(other.seasonNumber)}E${pad(other.episodeNumber)})`)
  const description = names.length
    ? `Delete “${held.ep.title}” from disk and unmonitor it in Sonarr. The same file holds ${listed(names)}, so ${names.length === 1 ? 'it is' : 'they are'} unmonitored too. The episodes stay in your library.`
    : `Delete “${held.ep.title}” from disk and unmonitor it in Sonarr. The episode stays in your library.`
  return <ConfirmSheet title="Delete episode file?" description={description}
    actions={[{ label: 'Delete and Unmonitor', run: () => onDelete(held.ep, held.sharing) }]}
    onClose={onClose} />
}

// `canRemove` comes from the ArrView server's identity: true or false once it has arrived, null before. It is captured with the
// movie, so the open sheet's text and actions stay as they opened. Opened before the identity arrived, the sheet offers neither
// Delete and Remove nor the 1.08 sentence; opening it again shows what the identity says.
export function MovieDeleteSheet({ movie, canRemove, onUnmonitor, onRemove, onClose }) {
  const held = useCapture(() => ({ movie: capture(movie), canRemove }))
  return <ConfirmSheet title="Delete movie?" description={`“${held.movie.title}”: Delete and Unmonitor deletes the file but keeps the movie in Radarr, unmonitored. Delete and Remove deletes files and removes the movie from Radarr.${held.canRemove === false ? ' Removing movies needs ArrView Server 1.08 or later.' : ''}`}
    actions={[
      { label: 'Delete and Unmonitor', run: () => onUnmonitor(held.movie) },
      ...(held.canRemove ? [{ label: 'Delete and Remove from Radarr', run: () => onRemove(held.movie) }] : []),
    ]} onClose={onClose} />
}
