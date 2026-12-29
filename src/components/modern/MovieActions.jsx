import { useState, useEffect } from 'react'
import Icon from '../Icon.jsx'
import { MonitorToggle, supportsMovieRemoval } from '../MediaControls'
import ReleaseSearchModal from '../ReleaseSearchModal'
import { MovieDeleteSheet } from '../MediaSheets'
import { isMovieMissing } from '../../media'

// True when the primary pointer can hover. The tile overlay is only rendered then.
export function useHoverCapable() {
  const read = () => typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover)').matches === true
  const [capable, setCapable] = useState(read)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia('(hover: hover)')
    const update = () => setCapable(query.matches === true)
    update()
    query.addEventListener?.('change', update)
    return () => query.removeEventListener?.('change', update)
  }, [])
  return capable
}

// Download (or Search, D218, for a movie without Download), Interactive Search, Monitored and Delete for one movie, and with `openHref` (the movie page) a link to the movie
// in Radarr before Delete, as the show page has for Sonarr.
// variant: 'page' (text buttons), 'row' (icons, Download with text), 'overlay' (as row), 'overlay-small' (icons only).
export default function MovieActions({ movie, actions, identity, onChanged, onToast, onRemoved, variant = 'row', openHref = null }) {
  const [searching, setSearching] = useState(false)
  const [interactive, setInteractive] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const text = variant === 'page'
  const iconOnly = variant === 'overlay-small'
  async function download() { setSearching(true); try { await actions.searchMovie(movie) } finally { setSearching(false) } }
  const spinner = <span className="spinner" style={{ width: 12, height: 12 }} />
  const downloadIcon = searching ? spinner : <Icon name="download-simple" />
  const searchIcon = searching ? spinner : <Icon name="arrows-clockwise" />
  return <>
    {isMovieMissing(movie)
      ? (iconOnly
        ? <button className="btn btn-icon m-attn-btn" aria-label="Download" title="Download" disabled={searching} onClick={download}>{downloadIcon}</button>
        : <button className="btn btn-attn btn-sm" disabled={searching} onClick={download}>{downloadIcon} Download</button>)
      : (iconOnly
        ? <button className="btn btn-icon" aria-label="Search" title="Search" disabled={searching} onClick={download}>{searchIcon}</button>
        : <button className="btn btn-secondary btn-sm" disabled={searching} onClick={download}>{searchIcon} Search</button>)}
    {text
      ? <button className="btn btn-secondary btn-sm" onClick={() => setInteractive(true)}><Icon name="magnifying-glass" /> Interactive Search</button>
      : <button className="btn btn-icon" aria-label="Interactive Search" title="Interactive Search" onClick={() => setInteractive(true)}><Icon name="magnifying-glass" /></button>}
    <MonitorToggle media={movie} service="radarr" onChanged={onChanged} onToast={onToast} />
    {openHref && <a className="btn btn-icon" href={openHref} target="_blank" rel="noopener noreferrer" title="Open in Radarr" aria-label="Open in Radarr">
      <Icon name="arrow-square-out" /></a>}
    {text
      ? <button className="btn btn-secondary btn-sm" onClick={() => setConfirm(true)}><Icon name="trash" /> Delete…</button>
      : <button className="btn btn-icon btn-icon-danger" aria-label={`Delete ${movie.title}`} title={`Delete ${movie.title}`} onClick={() => setConfirm(true)}><Icon name="trash" /></button>}
    {interactive && <ReleaseSearchModal movie={movie} onClose={() => setInteractive(false)} onToast={onToast} />}
    {confirm && <MovieDeleteSheet movie={movie} canRemove={identity ? supportsMovieRemoval(identity) : null}
      onUnmonitor={held => actions.unmonitorMovie(held)}
      onRemove={async held => { await actions.removeMovie(held); onRemoved?.() }}
      onClose={() => { setConfirm(false); onChanged() }} />}
  </>
}
