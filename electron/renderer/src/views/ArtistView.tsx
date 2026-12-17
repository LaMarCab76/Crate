import { memo, useCallback, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { Album, Artist } from '@shared/types/library'
import { Artwork } from '@renderer/components/Artwork'
import { ListPrefsMenu, SortDirectionButton } from '@renderer/components/ListPrefsMenu'
import { Icon } from '@renderer/components/Icon'
import { useListPrefs, useTweakStore } from '@renderer/stores/settingsStore'
import { useAlbumActions } from '@renderer/components/MediaActions'
import {
  createListPrefsDefaults,
  sortArtistAlbums,
  sortTracks,
  type ArtistAlbumSortBy,
  type ArtistTrackSortBy,
} from '@renderer/utils/listSort'
import { DiscGroupedTrackTable } from '@renderer/components/TrackTable'
import { fmtFileSize, fmtTotal } from '@renderer/utils/format'
import { toggleArtistFavorite, useArtistByUiId } from '@renderer/stores/libraryStore'
import { useQueueStore } from '@renderer/stores/queueStore'
import { ArtistArtworkPicker } from '@renderer/components/ArtistArtworkPicker'
import { useVirtualGrid } from '@renderer/utils/useVirtualGrid'

interface Props {
  artist: Artist
  onSelectAlbum?: (al: Album) => void
}

interface ArtistAlbumBlockProps {
  album: Album
  onSelectAlbum: (al: Album) => void
  onOpenAlbumMenu: (event: ReactMouseEvent<HTMLElement>, album: Album) => void
  trackSortBy: ArtistTrackSortBy
  trackSortDir: 'asc' | 'desc'
}

const TRACK_SORT_OPTIONS: Array<{ value: ArtistTrackSortBy, label: string }> = [
  { value: 'trackNo', label: 'Pista' },
  { value: 'title', label: 'Título' },
  { value: 'duration', label: 'Duración' },
  { value: 'plays', label: 'Reproducciones' },
]

const ALBUM_SORT_OPTIONS: Array<{ value: ArtistAlbumSortBy, label: string }> = [
  { value: 'year', label: 'Año' },
  { value: 'title', label: 'Título' },
  { value: 'trackCount', label: 'Pistas' },
]

function trackSortLabel(value: ArtistTrackSortBy): string {
  return TRACK_SORT_OPTIONS.find(option => option.value === value)?.label ?? value
}

function albumSortLabel(value: ArtistAlbumSortBy): string {
  return ALBUM_SORT_OPTIONS.find(option => option.value === value)?.label ?? value
}

const ArtistAlbumBlock = memo(function ArtistAlbumBlock({
  album: al,
  onSelectAlbum,
  onOpenAlbumMenu,
  trackSortBy,
  trackSortDir,
}: ArtistAlbumBlockProps) {
  const playNow = useQueueStore(state => state.playNow)
  const playShuffled = useQueueStore(state => state.playShuffled)
  const tracks = useMemo(
    () => sortTracks(al.tracks, trackSortBy, trackSortDir),
    [al.tracks, trackSortBy, trackSortDir],
  )
  const { total, totalSize } = useMemo(() => {
    let dur = 0
    let size = 0
    for (let i = 0; i < tracks.length; i++) {
      dur += tracks[i].d
      size += tracks[i].fileSize ?? 0
    }
    return { total: dur, totalSize: size }
  }, [tracks])

  return (
    <div
      className="artist-album"
      onContextMenu={e => onOpenAlbumMenu(e, al)}
    >
      <div className="aa-head">
        <div className="aa-art" onClick={() => onSelectAlbum(al)} onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          onSelectAlbum(al)
        }} role="button" tabIndex={0}>
          <Artwork album={al} size={128} radius={6} />
        </div>
        <div className="aa-meta">
          <div className="aa-kicker">{[al.genre, al.year].filter(Boolean).join(' · ')}</div>
          <div className="aa-title" onClick={() => onSelectAlbum(al)} onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            onSelectAlbum(al)
          }} role="button" tabIndex={0}>
            {al.title}
          </div>
          <div className="aa-sub">{tracks.length} tracks · {fmtTotal(total)} · {fmtFileSize(totalSize)}</div>
        </div>
        <div className="aa-actions">
          <button className="btn sm" type="button" onClick={() => { if (tracks[0]) void playNow(tracks[0], tracks) }}><Icon name="play" size={11} /> Play</button>
          <button className="btn ghost icon sm" type="button" title="Shuffle" onClick={() => { void playShuffled(tracks) }}><Icon name="shuffle" size={13} /></button>
          <button
            className="btn ghost icon sm"
            title="More"
            onClick={e => onOpenAlbumMenu(e, al)}
          >
            <Icon name="ellipsis" size={14} />
          </button>
        </div>
      </div>
      <DiscGroupedTrackTable
        tracks={tracks}
        showArt={false}
        showAlbum={false}
        showPlays={false}
        showSize
        showTrackNo
        showSource={false}
        compact
      />
    </div>
  )
})

const ArtistGridAlbumCard = memo(function ArtistGridAlbumCard({
  album: al,
  onSelectAlbum,
  onOpenAlbumMenu,
}: {
  album: Album
  onSelectAlbum: (al: Album) => void
  onOpenAlbumMenu: (event: ReactMouseEvent<HTMLElement>, album: Album) => void
}) {
  return (
    <div
      className="card"
      onClick={() => onSelectAlbum(al)}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelectAlbum(al)
      }}
      onContextMenu={e => onOpenAlbumMenu(e, al)}
      role="button"
      tabIndex={0}
    >
      <div className="art">
        <Artwork album={al} size={220} radius={6} />
        <div className="play-overlay"><div className="pb"><Icon name="play" size={14} /></div></div>
      </div>
      <div className="ti">{al.title}</div>
      <div className="su">{al.year} · {al.tracks.length} tracks</div>
    </div>
  )
})

export function ArtistView({ artist, onSelectAlbum }: Props) {
  const [mode, setMode] = useState<'discography' | 'albums'>('discography')
  const [artworkPickerOpen, setArtworkPickerOpen] = useState(false)
  const fresh = useArtistByUiId(artist?.id)
  const ar = fresh ?? artist
  const albumActions = useAlbumActions()
  const [prefs, setPrefs] = useListPrefs('artist')
  const layout = useTweakStore(s => s.tweak.layout)
  const defaults = useMemo(() => createListPrefsDefaults(), [])
  const playNow = useQueueStore(state => state.playNow)
  const playShuffled = useQueueStore(state => state.playShuffled)

  const allTracks = useMemo(
    () => (ar ? ar.albums.flatMap(a => a.tracks) : []),
    [ar],
  )

  const sortedAlbums = useMemo(
    () => (ar ? sortArtistAlbums(ar.albums, prefs.albumSortBy, prefs.albumSortDir) : []),
    [ar, prefs.albumSortBy, prefs.albumSortDir],
  )

  const totalPlays = useMemo(
    () => allTracks.reduce((s, t) => s + t.plays, 0),
    [allTracks],
  )

  const { setContainer: setGridContainer, setGrid, window: vgrid } = useVirtualGrid(
    mode === 'albums' ? sortedAlbums.length : 0,
    { layoutKey: layout },
  )

  const onSelectAlbumRef = useRef(onSelectAlbum)
  onSelectAlbumRef.current = onSelectAlbum
  const openAlbumMenuRef = useRef(albumActions.openAlbumMenu)
  openAlbumMenuRef.current = albumActions.openAlbumMenu

  const handleSelectAlbum = useCallback((al: Album) => {
    onSelectAlbumRef.current?.(al)
  }, [])

  const handleOpenAlbumMenu = useCallback((e: ReactMouseEvent<HTMLElement>, al: Album) => {
    openAlbumMenuRef.current(e, al)
  }, [])

  if (!ar) return null

  const renderedGridAlbums = mode === 'albums' ? sortedAlbums.slice(vgrid.start, vgrid.end) : sortedAlbums
  const gridContainerStyle = vgrid.padTop > 0 || vgrid.padBottom > 0
    ? { paddingTop: vgrid.padTop, paddingBottom: vgrid.padBottom }
    : undefined

  return (
    <div className="artist-page">
      <div className="artist-hero">
        <div className="bg">
          <Artwork album={ar} size={512} radius={0} eager />
        </div>
        {ar.dbId != null && (
          <button
            className="artist-artwork-edit"
            type="button"
            aria-haspopup="dialog"
            onClick={() => setArtworkPickerOpen(true)}
          >
            <Icon name="edit" size={13} />
            <span>Cambiar imagen</span>
          </button>
        )}
        <div className="meta">
          <div className="kicker">Artist</div>
          <div className="artist-title-row">
            <h1>{ar.name}</h1>
            {ar.dbId != null && (
              <button
                className="tb-icon-btn artist-fav-btn"
                onClick={() => { void toggleArtistFavorite(ar.dbId!, !ar.favorite) }}
                title={ar.favorite ? 'Remove from favorite artists' : 'Mark as favorite artist'}
              >
                <Icon name={ar.favorite ? 'heartF' : 'heart'} size={16} />
              </button>
            )}
          </div>
          <div className="stat">
            {ar.albums.length} album{ar.albums.length > 1 ? 's' : ''} · {allTracks.length} tracks · {totalPlays} plays
            {` · Álbumes ordenadas por ${albumSortLabel(prefs.albumSortBy)} (${prefs.albumSortDir})`}
            {` · Tracks ordenados por ${trackSortLabel(prefs.trackSortBy)} (${prefs.trackSortDir})`}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <button className="btn primary" type="button" onClick={() => { if (allTracks[0]) void playNow(allTracks[0], allTracks) }}><Icon name="play" size={12} /> Play</button>
            <button className="btn" type="button" onClick={() => { void playShuffled(allTracks) }}><Icon name="shuffle" size={14} /> Shuffle</button>
          </div>
        </div>
      </div>

      <div className="artist-view-controls">
        <div aria-hidden />
        <div className={`view-toggle${mode === 'albums' ? ' on-second' : ''}`} role="group" aria-label="Vista del artista">
          <span className="view-toggle-thumb" aria-hidden />
          <button className={mode === 'discography' ? 'on' : ''} onClick={() => setMode('discography')} title="Álbumes con pistas">
            <Icon name="list" size={13} /> Discografía
          </button>
          <button className={mode === 'albums' ? 'on' : ''} onClick={() => setMode('albums')} title="Sólo álbumes">
            <Icon name="grid" size={13} /> Álbumes
          </button>
        </div>
        <div className="actions list-toolbar artist-view-filter">
          <ListPrefsMenu
            buttonLabel="Filtro"
            menuTitle="Artista"
            onReset={() => setPrefs(defaults.artist)}
          >
            <div className="list-prefs-row">
              <div className="list-prefs-label">Ordenar álbumes</div>
              <div className="list-prefs-row-inline">
                <select
                  className="list-select"
                  value={prefs.albumSortBy}
                  onChange={e => setPrefs({ albumSortBy: e.target.value as ArtistAlbumSortBy })}
                  aria-label="Ordenar álbumes"
                >
                  {ALBUM_SORT_OPTIONS.map(option => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
                <SortDirectionButton
                  direction={prefs.albumSortDir}
                  onToggle={() => setPrefs({ albumSortDir: prefs.albumSortDir === 'asc' ? 'desc' : 'asc' })}
                />
              </div>
            </div>
            <div className="list-prefs-row">
              <div className="list-prefs-label">Ordenar tracks</div>
              <div className="list-prefs-row-inline">
                <select
                  className="list-select"
                  value={prefs.trackSortBy}
                  onChange={e => setPrefs({ trackSortBy: e.target.value as ArtistTrackSortBy })}
                  aria-label="Ordenar tracks"
                >
                  {TRACK_SORT_OPTIONS.map(option => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
                <SortDirectionButton
                  direction={prefs.trackSortDir}
                  onToggle={() => setPrefs({ trackSortDir: prefs.trackSortDir === 'asc' ? 'desc' : 'asc' })}
                />
              </div>
            </div>
          </ListPrefsMenu>
        </div>
      </div>

      {mode === 'discography' ? (
        sortedAlbums.map(al => (
          <ArtistAlbumBlock
            key={al.id}
            album={al}
            onSelectAlbum={handleSelectAlbum}
            onOpenAlbumMenu={handleOpenAlbumMenu}
            trackSortBy={prefs.trackSortBy}
            trackSortDir={prefs.trackSortDir}
          />
        ))
      ) : (
        <div ref={setGridContainer} style={gridContainerStyle}>
          <div className="artist-grid grid" ref={setGrid}>
            {renderedGridAlbums.map(al => (
              <ArtistGridAlbumCard
                key={al.id}
                album={al}
                onSelectAlbum={handleSelectAlbum}
                onOpenAlbumMenu={handleOpenAlbumMenu}
              />
            ))}
          </div>
        </div>
      )}
      {artworkPickerOpen && <ArtistArtworkPicker artist={ar} onClose={() => setArtworkPickerOpen(false)} />}
      {albumActions.elements}
    </div>
  )
}
