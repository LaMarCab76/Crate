import { memo, type MouseEvent, useCallback, useDeferredValue, useMemo, useRef } from 'react'
import type { GenreAlbumSortBy, GenresSortBy } from '@renderer/utils/listSort'
import type { Album } from '@shared/types/library'
import { Artwork } from '@renderer/components/Artwork'
import { useAlbumActions } from '@renderer/components/MediaActions'
import { ListPrefsMenu, SortDirectionButton } from '@renderer/components/ListPrefsMenu'
import { useVisibleAlbums } from '@renderer/stores/libraryStore'
import { sortAlbums, sortGenreGroupsByNameOrCount, createListPrefsDefaults } from '@renderer/utils/listSort'
import { useListPrefs, useTweakStore } from '@renderer/stores/settingsStore'
import { useContainerWidth, useVirtualVariableRows } from '@renderer/utils/useVirtualGrid'

const GENRE_SORT_OPTIONS: Array<{ value: GenresSortBy, label: string }> = [
  { value: 'name', label: 'Nombre de género' },
  { value: 'albumCount', label: 'Cantidad de álbumes' },
]

const ALBUM_SORT_OPTIONS: Array<{ value: GenreAlbumSortBy, label: string }> = [
  { value: 'dateAdded', label: 'Date Added' },
  { value: 'title', label: 'Título' },
  { value: 'artist', label: 'Artista' },
  { value: 'year', label: 'Año' },
]

function byGenreLabel(sortBy: GenresSortBy): string {
  return GENRE_SORT_OPTIONS.find(option => option.value === sortBy)?.label ?? sortBy
}

function byAlbumLabel(sortBy: GenreAlbumSortBy): string {
  return ALBUM_SORT_OPTIONS.find(option => option.value === sortBy)?.label ?? sortBy
}

type GenreVirtualRow =
  | { kind: 'header'; key: string; genre: string; count: number; isFirst: boolean }
  | { kind: 'cards'; key: string; albums: Album[]; isLastInGroup: boolean }

const CARD_META_HEIGHT = 48
const SECTION_GAP = 24

interface GenreAlbumCardProps {
  album: Album
  onSelect: (al: Album) => void
  onContextMenu: (e: MouseEvent<HTMLElement>, al: Album) => void
}

const GenreAlbumCard = memo(function GenreAlbumCard({ album: al, onSelect, onContextMenu }: GenreAlbumCardProps) {
  return (
    <div
      className="card"
      onClick={() => onSelect(al)}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(al)
      }}
      onContextMenu={e => onContextMenu(e, al)}
      role="button"
      tabIndex={0}
    >
      <div className="art"><Artwork album={al} size={220} /></div>
      <div className="ti">{al.title}</div>
      <div className="su">{al.artist}</div>
    </div>
  )
})

export function GenresView({ onSelectAlbum }: { onSelectAlbum?: (al: Album) => void }) {
  const albums = useVisibleAlbums()
  const [prefs, setPrefs] = useListPrefs('genres')
  const deferredQuery = useDeferredValue(prefs.query)
  const layout = useTweakStore(s => s.tweak.layout)
  const albumActions = useAlbumActions()
  const defaults = useMemo(() => createListPrefsDefaults(), [])
  const { setRef: setWidthRef, width: contentWidth } = useContainerWidth(960)

  const groups = useMemo(() => {
    const byGenre: Record<string, Album[]> = {}
    const query = deferredQuery.trim().toLowerCase()

    albums.forEach(a => {
      const genre = a.genre || 'Unknown'
      if (query && !genre.toLowerCase().includes(query)) return
      const bucket = byGenre[genre] || []
      bucket.push(a)
      byGenre[genre] = bucket
    })

    const grouped = Object.entries(byGenre).map(([genre, list]) => [
      genre,
      sortAlbums(list, prefs.albumSortBy, prefs.albumSortDir),
    ] as [string, Album[]])

    return sortGenreGroupsByNameOrCount(grouped, prefs.sortBy, prefs.sortDir)
  }, [albums, deferredQuery, prefs.sortBy, prefs.sortDir, prefs.albumSortBy, prefs.albumSortDir])

  const isEditorial = layout === 'editorial'
  const minCol = isEditorial ? 200 : 168
  const colGap = isEditorial ? 24 : 22
  const rowGap = isEditorial ? 32 : 26
  const headerHeight = isEditorial ? 44 : 38
  const cols = Math.max(1, Math.floor((contentWidth + colGap) / (minCol + colGap)))
  const cardWidth = Math.max(minCol, (contentWidth - (cols - 1) * colGap) / cols)
  const cardHeight = Math.round(cardWidth + CARD_META_HEIGHT)

  const { rows, rowHeights, totalAlbums } = useMemo(() => {
    const nextRows: GenreVirtualRow[] = []
    const nextHeights: number[] = []
    let count = 0
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const [genre, list] = groups[gIdx]
      count += list.length
      const isFirst = gIdx === 0
      nextRows.push({ kind: 'header', key: `h:${genre}`, genre, count: list.length, isFirst })
      nextHeights.push(headerHeight + (isFirst ? 0 : SECTION_GAP))
      for (let i = 0; i < list.length; i += cols) {
        const isLastInGroup = i + cols >= list.length
        nextRows.push({
          kind: 'cards',
          key: `r:${genre}:${i}`,
          albums: list.slice(i, i + cols),
          isLastInGroup,
        })
        nextHeights.push(cardHeight + (isLastInGroup ? 0 : rowGap))
      }
    }
    return { rows: nextRows, rowHeights: nextHeights, totalAlbums: count }
  }, [groups, cols, headerHeight, cardHeight, rowGap])

  const shouldVirtualize = totalAlbums > 24 || groups.length > 8
  const { setBody, window: vwin } = useVirtualVariableRows(rowHeights, 600, shouldVirtualize)

  const onSelectAlbumRef = useRef(onSelectAlbum)
  onSelectAlbumRef.current = onSelectAlbum
  const openAlbumMenuRef = useRef(albumActions.openAlbumMenu)
  openAlbumMenuRef.current = albumActions.openAlbumMenu

  const handleSelectAlbum = useCallback((al: Album) => {
    onSelectAlbumRef.current?.(al)
  }, [])

  const handleContextMenu = useCallback((e: MouseEvent<HTMLElement>, al: Album) => {
    openAlbumMenuRef.current(e, al)
  }, [])

  if (albums.length === 0) {
    return (
      <div style={{ padding: 48, color: 'var(--text-secondary)' }}>
        No music yet. Add a folder from Library Sources to import your music.
      </div>
    )
  }

  if (groups.length === 0) {
    return (
      <div className="search-section" style={{ padding: 24, color: 'var(--text-tertiary)' }}>
        No hay resultados para este filtro.
      </div>
    )
  }

  const visibleRows = rows.slice(vwin.start, vwin.end)

  return (
    <>
      <div className="lib-head">
        <div>
          <h1>Genres</h1>
          <div className="sub">
            {groups.length} géneros · Ordenado por {byGenreLabel(prefs.sortBy)}{prefs.sortDir === 'desc' ? ' · Desc' : ' · Asc'} · {`Álbums ordenados por ${byAlbumLabel(prefs.albumSortBy)}${prefs.albumSortDir === 'desc' ? ' (desc)' : ' (asc)'}`}
            {prefs.query.trim() ? ` · Filtrado por texto “${prefs.query.trim()}”` : ''}
          </div>
        </div>
        <div className="actions list-toolbar">
          <ListPrefsMenu buttonLabel="Filtro" menuTitle="Géneros" onReset={() => setPrefs(defaults.genres)}>
            <div className="list-prefs-row">
              <div className="list-prefs-label">Ordenar géneros por</div>
              <div className="list-prefs-row-inline">
                <select
                  className="list-select"
                  value={prefs.sortBy}
                  onChange={e => setPrefs({ sortBy: e.target.value as GenresSortBy })}
                >
                  {GENRE_SORT_OPTIONS.map(option => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
                <SortDirectionButton
                  direction={prefs.sortDir}
                  onToggle={() => setPrefs({ sortDir: prefs.sortDir === 'asc' ? 'desc' : 'asc' })}
                />
              </div>
            </div>
            <div className="list-prefs-row">
              <div className="list-prefs-label">Ordenar álbumes por</div>
              <div className="list-prefs-row-inline">
                <select
                  className="list-select"
                  value={prefs.albumSortBy}
                  onChange={e => setPrefs({ albumSortBy: e.target.value as GenreAlbumSortBy })}
                  aria-label="Ordenar álbumes del género"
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
          </ListPrefsMenu>
        </div>
      </div>

      <div ref={setWidthRef} style={{ padding: '0 20px 28px' }}>
        <div
          ref={setBody}
          style={vwin.padTop > 0 || vwin.padBottom > 0 ? { paddingTop: vwin.padTop, paddingBottom: vwin.padBottom } : undefined}
        >
          {visibleRows.map(row => row.kind === 'header' ? (
            <div
              key={row.key}
              className="sec-head"
              style={{ padding: '8px 0 8px', marginTop: row.isFirst ? 0 : SECTION_GAP }}
            >
              <h2>{row.genre}</h2>
              <div className="muted tiny">{row.count} album{row.count > 1 ? 'es' : ''}</div>
            </div>
          ) : (
            <div
              key={row.key}
              className="grid"
              style={{
                padding: 0,
                marginBottom: row.isLastInGroup ? 0 : rowGap,
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
              }}
            >
              {row.albums.map(al => (
                <GenreAlbumCard
                  key={al.id}
                  album={al}
                  onSelect={handleSelectAlbum}
                  onContextMenu={handleContextMenu}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
      {albumActions.elements}
    </>
  )
}
