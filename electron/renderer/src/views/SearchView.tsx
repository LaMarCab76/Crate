import { useEffect, useMemo, useState } from 'react'
import type { Album, Artist } from '@shared/types/library'
import type { SearchResultsPayload } from '@shared/types/ipc-contract'
import type { DbTrack } from '@shared/types/db'
import { Artwork } from '@renderer/components/Artwork'
import { useAlbumActions } from '@renderer/components/MediaActions'
import { TrackTable } from '@renderer/components/TrackTable'
import { dbToUiAlbum, dbToUiArtist, dbToUiTrack } from '@renderer/stores/adapters'

const SEARCH_RESULT_LIMIT = 20
const ALBUM_TRACK_BATCH_SIZE = 4
const MAX_ALBUM_TRACK_FETCHES = 12

interface Props {
  query: string
  onSelectAlbum?: (al: Album) => void
  onSelectArtist?: (ar: Artist) => void
}

export function SearchView({ query, onSelectAlbum, onSelectArtist }: Props) {
  const [results, setResults] = useState<SearchResultsPayload>({ tracks: [], albums: [], artists: [] })
  const [albumTracks, setAlbumTracks] = useState<Record<number, DbTrack[]>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const albumActions = useAlbumActions()

  useEffect(() => {
    let canceled = false
    const trimmed = query.trim()
    if (trimmed.length === 0) {
      setResults({ tracks: [], albums: [], artists: [] })
      setAlbumTracks({})
      setLoading(false)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    const handle = window.setTimeout(async () => {
      try {
        const res = await window.api.library.search(trimmed, SEARCH_RESULT_LIMIT)
        if (canceled) return

        // Show search hits immediately instead of blocking on every album's tracklist IPC.
        setResults(res)
        setAlbumTracks({})
        setLoading(false)

        const albumsToHydrate = res.albums.slice(0, MAX_ALBUM_TRACK_FETCHES)
        if (albumsToHydrate.length === 0) return

        const albumTrackPairs: Array<readonly [number, DbTrack[]]> = []
        let failedCount = 0
        for (let i = 0; i < albumsToHydrate.length; i += ALBUM_TRACK_BATCH_SIZE) {
          if (canceled) return
          const batch = albumsToHydrate.slice(i, i + ALBUM_TRACK_BATCH_SIZE)
          const batchResults = await Promise.allSettled(
            batch.map(async album => [album.id, await window.api.library.albumTracks(album.id)] as const),
          )
          for (const result of batchResults) {
            if (result.status === 'fulfilled') albumTrackPairs.push(result.value)
            else failedCount += 1
          }
        }
        if (!canceled) {
          setAlbumTracks(Object.fromEntries(albumTrackPairs))
          if (failedCount > 0) {
            setError('Algunos álbumes no pudieron completar sus pistas; se muestran los demás resultados.')
          }
        }
      } catch (searchError) {
        if (!canceled) {
          setError(searchError instanceof Error ? searchError.message : 'No se pudo completar la búsqueda.')
        }
      } finally {
        if (!canceled) setLoading(false)
      }
    }, 120)
    return () => {
      canceled = true
      window.clearTimeout(handle)
    }
  }, [query])

  const tracks = useMemo(() => results.tracks.map(dbToUiTrack), [results.tracks])
  const albums = useMemo(
    () => results.albums.map(a => dbToUiAlbum(a, (albumTracks[a.id] ?? []).map(dbToUiTrack))),
    [results.albums, albumTracks],
  )
  const artists = useMemo(() => results.artists.map(a => dbToUiArtist(a)), [results.artists])

  return (
    <div className="search-page">
      {query.trim().length === 0 ? (
        <div className="search-section">
          <h3>Recent searches</h3>
          <div style={{ color: 'var(--text-tertiary)', fontSize: 13 }}>
            (Recent searches will appear here once you start searching.)
          </div>
        </div>
      ) : loading && tracks.length === 0 && albums.length === 0 && artists.length === 0 ? (
        <div style={{ padding: 24, color: 'var(--text-tertiary)' }}>Searching…</div>
      ) : (
        <>
          {error && <div className="device-warning inline" role="status">{error}</div>}
          {tracks.length > 0 && (
            <div className="search-section">
              <h3>Songs</h3>
              <TrackTable tracks={tracks} showArt showPlays={false} />
            </div>
          )}
          {albums.length > 0 && (
            <div className="search-section">
              <h3>Albums</h3>
              <div className="grid" style={{ padding: 0 }}>
                {albums.map(al => (
                  <div
                    key={al.id}
                    className="card"
                    onClick={() => onSelectAlbum?.(al)}
                    onKeyDown={event => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      onSelectAlbum?.(al)
                    }}
                    onContextMenu={e => albumActions.openAlbumMenu(e, al)}
                    role="button"
                    tabIndex={0}
                  >
                    <div className="art"><Artwork album={al} size={220} /></div>
                    <div className="ti">{al.title}</div>
                    <div className="su">{al.artist}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {artists.length > 0 && (
            <div className="search-section">
              <h3>Artists</h3>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24 }}>
                {artists.map(ar => (
                  <div
                    key={ar.id}
                    className="card"
                    style={{ width: 120 }}
                    onClick={() => onSelectArtist?.(ar)}
                    onKeyDown={event => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      onSelectArtist?.(ar)
                    }}
                    role="button"
                    tabIndex={0}
                  >
                    <div className="art" style={{ borderRadius: '50%', overflow: 'hidden' }}>
                      <Artwork album={ar} size={120} />
                    </div>
                    <div className="ti" style={{ textAlign: 'center' }}>{ar.name}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {!loading && tracks.length === 0 && albums.length === 0 && artists.length === 0 && (
            <div style={{ padding: 24, color: 'var(--text-tertiary)' }}>No results for "{query}".</div>
          )}
        </>
      )}
      {albumActions.elements}
    </div>
  )
}
