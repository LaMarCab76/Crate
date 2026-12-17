import { memo, type MouseEvent, useCallback, useDeferredValue, useMemo, useRef } from 'react'
import type { AlbumsSortBy } from '@renderer/utils/listSort'
import type { Album, Track } from '@shared/types/library'
import { Artwork } from '@renderer/components/Artwork'
import { Icon } from '@renderer/components/Icon'
import { ListPrefsDivider, ListPrefsMenu, ListPrefsOptions, SortDirectionButton } from '@renderer/components/ListPrefsMenu'
import { useVisibleAlbums } from '@renderer/stores/libraryStore'
import { useListPrefs, useTweakStore } from '@renderer/stores/settingsStore'
import { createListPrefsDefaults, albumMatchesQuery, sortAlbums } from '@renderer/utils/listSort'
import { useQueueStore } from '@renderer/stores/queueStore'
import { useAlbumActions } from '@renderer/components/MediaActions'
import { SourceBadge } from '@renderer/components/SourceBadge'
import { useVirtualGrid } from '@renderer/utils/useVirtualGrid'

type AlbumsViewMode = 'albums' | 'recent'

const ALBUMS_SORT_OPTIONS: Array<{ value: AlbumsSortBy, label: string }> = [
  { value: 'dateAdded', label: 'Date Added' },
  { value: 'title', label: 'Título' },
  { value: 'artist', label: 'Artista' },
  { value: 'year', label: 'Año' },
]

function formatAlbumSort(sortBy: AlbumsSortBy): string {
  return ALBUMS_SORT_OPTIONS.find(o => o.value === sortBy)?.label ?? sortBy
}

const albumFolderIdsCache = new WeakMap<readonly Track[], readonly number[]>()

function getAlbumFolderIds(tracks: readonly Track[]): readonly number[] {
  let ids = albumFolderIdsCache.get(tracks)
  if (!ids) {
    const seen: number[] = []
    for (let i = 0; i < tracks.length; i++) {
      const fid = tracks[i].folderId
      if (fid != null && !seen.includes(fid)) seen.push(fid)
    }
    ids = seen
    albumFolderIdsCache.set(tracks, ids)
  }
  return ids
}

interface AlbumCardProps {
  album: Album
  onSelect: (al: Album) => void
  onPlay: (al: Album, e?: MouseEvent<HTMLElement>) => void
  onContextMenu: (e: MouseEvent<HTMLElement>, al: Album) => void
}

const AlbumCard = memo(function AlbumCard({ album: al, onSelect, onPlay, onContextMenu }: AlbumCardProps) {
  const folderIds = getAlbumFolderIds(al.tracks)
  return (
    <div
      className="card"
      onClick={() => onSelect(al)}
      onKeyDown={event => {
        // Keys on the inner play button belong to that button.
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(al)
      }}
      onContextMenu={e => onContextMenu(e, al)}
      role="button"
      tabIndex={0}
    >
      <div className="art">
        <Artwork album={al} size={220} radius={0} />
        <div className="play-overlay">
          <button
            type="button"
            className="pb"
            onClick={e => {
              onPlay(al, e)
            }}
            title="Play album"
          >
            <Icon name="play" size={14} />
          </button>
        </div>
      </div>
      <div className="ti">{al.title}</div>
      <div className="su with-source">
        <span>{[al.artist, al.year > 0 ? al.year : null].filter(Boolean).join(' · ')}</span>
        <SourceBadge
          folderIds={folderIds}
          provider={al.tracks[0]?.provider}
          appearance="icon"
        />
      </div>
    </div>
  )
})

export function AlbumsView({
  onSelect,
  mode = 'albums',
}: {
  onSelect?: (al: Album) => void
  mode?: AlbumsViewMode
}) {
  const albums = useVisibleAlbums()
  const [prefs, setPrefs] = useListPrefs('albums')
  const deferredQuery = useDeferredValue(prefs.query)
  const layout = useTweakStore(s => s.tweak.layout)
  const defaults = useMemo(() => createListPrefsDefaults(), [])
  const playNow = useQueueStore(s => s.playNow)
  const albumActions = useAlbumActions()
  const title = mode === 'recent' ? 'Recently Added' : 'Albums'

  const visibleAlbums = useMemo(() => {
    // Recently Added is a fixed view: always newest-first by date added,
    // decoupled from the Albums sort/filter preferences.
    if (mode === 'recent') {
      return sortAlbums(albums, 'dateAdded', 'desc')
    }

    const query = deferredQuery.trim().toLowerCase()
    const list = albums.filter(album => {
      if (prefs.onlyWithArtwork && !album.artworkPath) return false

      if (prefs.yearMin != null && album.year < prefs.yearMin) return false
      if (prefs.yearMax != null && album.year > prefs.yearMax) return false

      if (!query) return true
      return albumMatchesQuery(album, query)
    })

    return sortAlbums(list, prefs.sortBy, prefs.sortDir)
  }, [mode, albums, prefs.onlyWithArtwork, deferredQuery, prefs.sortBy, prefs.sortDir, prefs.yearMin, prefs.yearMax])

  const { setContainer, setGrid, window: vgrid } = useVirtualGrid(visibleAlbums.length, {
    layoutKey: layout,
  })

  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const openAlbumMenuRef = useRef(albumActions.openAlbumMenu)
  openAlbumMenuRef.current = albumActions.openAlbumMenu

  const handleSelect = useCallback((album: Album) => {
    onSelectRef.current?.(album)
  }, [])

  const handlePlayAlbum = useCallback((album: Album, e?: MouseEvent<HTMLElement>) => {
    if (e) e.stopPropagation()
    if (!album.tracks || album.tracks.length === 0) return
    void playNow(album.tracks[0], album.tracks)
  }, [playNow])

  const handleContextMenu = useCallback((e: MouseEvent<HTMLElement>, album: Album) => {
    openAlbumMenuRef.current(e, album)
  }, [])

  if (albums.length === 0) {
    return (
      <div style={{ padding: 48, color: 'var(--text-secondary)' }}>
        No albums yet. Add a folder from Library Sources to import your music.
      </div>
    )
  }

  const sortLabel = formatAlbumSort(prefs.sortBy)
  const filters = [
    ...prefs.query.trim() ? [`texto “${prefs.query.trim()}”`] : [],
    ...(prefs.onlyWithArtwork ? ['con carátula'] : []),
    ...(prefs.yearMin != null ? [`desde ${prefs.yearMin}`] : []),
    ...(prefs.yearMax != null ? [`hasta ${prefs.yearMax}`] : []),
  ]

  const subtitle =
    mode === 'recent'
      ? `${visibleAlbums.length} álbum${visibleAlbums.length === 1 ? '' : 's'} · Ordenado por Date Added · Desc`
      : `${visibleAlbums.length} álbum${visibleAlbums.length === 1 ? '' : 's'} · ` +
        `Ordenado por ${sortLabel}${prefs.sortDir === 'desc' ? ' · Desc' : ' · Asc'}` +
        (filters.length > 0 ? ` · Filtrado por ${filters.join(', ')}` : '')

  const renderedAlbums = visibleAlbums.slice(vgrid.start, vgrid.end)
  const containerStyle = vgrid.padTop > 0 || vgrid.padBottom > 0
    ? { paddingTop: vgrid.padTop, paddingBottom: vgrid.padBottom }
    : undefined

  return (
    <>
      <div className="lib-head">
        <div>
          <h1>{title}</h1>
          <div className="sub" title={subtitle}>{subtitle}</div>
        </div>
        {mode === 'albums' && (
        <div className="actions list-toolbar">
          <ListPrefsMenu buttonLabel="Filtro" menuTitle="Albums" onReset={() => setPrefs(defaults.albums)}>
            <ListPrefsOptions
              label="Ordenar por"
              ariaLabel="Ordenar álbumes"
              value={prefs.sortBy}
              options={ALBUMS_SORT_OPTIONS}
              onChange={sortBy => setPrefs({ sortBy })}
            />
            <ListPrefsDivider />
            <SortDirectionButton
              direction={prefs.sortDir}
              onToggle={() => setPrefs({ sortDir: prefs.sortDir === 'asc' ? 'desc' : 'asc' })}
            />
            <label className="list-toggle">
              <input
                type="checkbox"
                checked={prefs.onlyWithArtwork}
                onChange={e => setPrefs({ onlyWithArtwork: e.target.checked })}
              />
              Solo con arte
            </label>
            <ListPrefsDivider />
            <div className="list-prefs-row">
              <div className="list-prefs-label">Filtrar por año</div>
              <div className="list-prefs-row-inline">
                <input
                  className="list-input list-input--small"
                  type="number"
                  placeholder="Desde"
                  value={prefs.yearMin ?? ''}
                  onChange={e => {
                    const value = e.target.value.trim()
                    const parsed = value ? Number(value) : null
                    setPrefs({ yearMin: Number.isFinite(parsed) ? parsed : null })
                  }}
                />
                <input
                  className="list-input list-input--small"
                  type="number"
                  placeholder="Hasta"
                  value={prefs.yearMax ?? ''}
                  onChange={e => {
                    const value = e.target.value.trim()
                    const parsed = value ? Number(value) : null
                    setPrefs({ yearMax: Number.isFinite(parsed) ? parsed : null })
                  }}
                />
              </div>
            </div>
          </ListPrefsMenu>
        </div>
        )}
      </div>
      {visibleAlbums.length === 0 ? (
        <div className="list-empty">No hay resultados para este filtro.</div>
      ) : (
        <div ref={setContainer} style={containerStyle}>
          <div className="grid" ref={setGrid}>
            {renderedAlbums.map(al => (
              <AlbumCard
                key={al.id}
                album={al}
                onSelect={handleSelect}
                onPlay={handlePlayAlbum}
                onContextMenu={handleContextMenu}
              />
            ))}
          </div>
        </div>
      )}
      {albumActions.elements}
    </>
  )
}
