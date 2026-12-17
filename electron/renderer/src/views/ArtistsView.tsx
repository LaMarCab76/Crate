import { memo, useCallback, useDeferredValue, useMemo, useRef } from 'react'
import type { ArtistsSortBy } from '@renderer/utils/listSort'
import type { Album, Artist } from '@shared/types/library'
import { Artwork } from '@renderer/components/Artwork'
import { Icon } from '@renderer/components/Icon'
import { ListPrefsDivider, ListPrefsMenu, ListPrefsOptions, SortDirectionButton } from '@renderer/components/ListPrefsMenu'
import { useListPrefs, useTweakStore } from '@renderer/stores/settingsStore'
import { createListPrefsDefaults, sortArtists } from '@renderer/utils/listSort'
import { toggleArtistFavorite, useVisibleArtists } from '@renderer/stores/libraryStore'
import { SourceBadge } from '@renderer/components/SourceBadge'
import { useVirtualGrid } from '@renderer/utils/useVirtualGrid'

const ARTISTS_SORT_OPTIONS: Array<{ value: ArtistsSortBy, label: string }> = [
  { value: 'name', label: 'Nombre' },
  { value: 'albumCount', label: 'Álbums' },
  { value: 'trackCount', label: 'Tracks' },
  { value: 'favorite', label: 'Favoritos' },
]

function sortArtistsLabel(sortBy: ArtistsSortBy): string {
  return ARTISTS_SORT_OPTIONS.find(option => option.value === sortBy)?.label ?? sortBy
}

const artistFolderIdsCache = new WeakMap<readonly Album[], readonly number[]>()

function getArtistFolderIds(albums: readonly Album[]): readonly number[] {
  let ids = artistFolderIdsCache.get(albums)
  if (!ids) {
    const seen: number[] = []
    for (let i = 0; i < albums.length; i++) {
      const tracks = albums[i].tracks
      for (let j = 0; j < tracks.length; j++) {
        const fid = tracks[j].folderId
        if (fid != null && !seen.includes(fid)) seen.push(fid)
      }
    }
    ids = seen
    artistFolderIdsCache.set(albums, ids)
  }
  return ids
}

interface ArtistCardProps {
  artist: Artist
  onSelect: (ar: Artist) => void
}

const ArtistCard = memo(function ArtistCard({ artist: ar, onSelect }: ArtistCardProps) {
  const folderIds = getArtistFolderIds(ar.albums)
  return (
    <div
      className="card artist-card"
      onClick={() => onSelect(ar)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(ar)
      }}
      role="button"
      tabIndex={0}
    >
      <div className="artist-card-cover">
        <div className="art">
          <Artwork album={ar} size={220} radius={0} />
        </div>
        {ar.dbId != null && (
          <button
            type="button"
            className={`artist-card-fav${ar.favorite ? ' on' : ''}`}
            onClick={e => {
              e.stopPropagation()
              void toggleArtistFavorite(ar.dbId!, !ar.favorite)
            }}
            title={ar.favorite ? 'Remove from favorites' : 'Mark as favorite'}
            aria-label={ar.favorite ? 'Remove from favorites' : 'Mark as favorite'}
            aria-pressed={!!ar.favorite}
          >
            <Icon name={ar.favorite ? 'heartF' : 'heart'} size={14} />
          </button>
        )}
      </div>
      <div className="ti">{ar.name}</div>
      <div className="su with-source">
        <span>{ar.albums.length} album{ar.albums.length === 1 ? '' : 'es'} · {ar.trackCount} tracks</span>
        <SourceBadge
          folderIds={folderIds}
          provider={ar.albums[0]?.tracks[0]?.provider}
          appearance="icon"
        />
      </div>
    </div>
  )
})

export function ArtistsView({ onSelect }: { onSelect?: (ar: Artist) => void }) {
  const all = useVisibleArtists()
  const [prefs, setPrefs] = useListPrefs('artists')
  const deferredQuery = useDeferredValue(prefs.query)
  const layout = useTweakStore(s => s.tweak.layout)
  const defaults = useMemo(() => createListPrefsDefaults(), [])

  const list = useMemo(() => {
    const query = deferredQuery.trim().toLowerCase()
    const filtered = all
      .filter(ar => !prefs.principalOnly || ar.trackCount > 0)
      .filter(ar => !query || ar.name.toLowerCase().includes(query))

    return sortArtists(filtered, prefs.sortBy, prefs.sortDir)
  }, [all, deferredQuery, prefs.principalOnly, prefs.sortBy, prefs.sortDir])

  const { setContainer, setGrid, window: vgrid } = useVirtualGrid(list.length, {
    layoutKey: layout,
  })

  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const handleSelect = useCallback((ar: Artist) => {
    onSelectRef.current?.(ar)
  }, [])

  const filters = [
    ...prefs.query.trim() ? [`texto “${prefs.query.trim()}”`] : [],
    ...(prefs.principalOnly ? ['solo principales'] : []),
  ]
  const subtitle = `${list.length} artistas` +
    (filters.length > 0 ? ` · Filtrado por ${filters.join(', ')}` : '') +
    ` · Ordenado por ${sortArtistsLabel(prefs.sortBy)}${prefs.sortDir === 'desc' ? ' · Descendente' : ' · Ascendente'}`

  if (all.length === 0) {
    return (
      <div style={{ padding: 48, color: 'var(--text-secondary)' }}>
        No artists yet. Import a folder from Preferences → Library to populate your collection.
      </div>
    )
  }

  const renderedArtists = list.slice(vgrid.start, vgrid.end)
  const containerStyle = vgrid.padTop > 0 || vgrid.padBottom > 0
    ? { paddingTop: vgrid.padTop, paddingBottom: vgrid.padBottom }
    : undefined

  return (
    <>
      <div className="lib-head">
        <div>
          <h1>Artists</h1>
          <div className="sub" title={subtitle}>{subtitle}</div>
        </div>
        <div className="actions list-toolbar">
          <ListPrefsMenu buttonLabel="Filtro" menuTitle="Artists" onReset={() => setPrefs(defaults.artists)}>
            <ListPrefsOptions
              label="Ordenar por"
              ariaLabel="Ordenar artistas"
              value={prefs.sortBy}
              options={ARTISTS_SORT_OPTIONS}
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
                checked={prefs.principalOnly}
                onChange={e => setPrefs({ principalOnly: e.target.checked })}
              />
              Principal
            </label>
          </ListPrefsMenu>
        </div>
      </div>
      {list.length === 0 ? (
        <div className="list-empty">No se encontraron artistas con este filtro.</div>
      ) : (
        <div ref={setContainer} style={containerStyle}>
          <div className="grid artists-grid" ref={setGrid}>
            {renderedArtists.map(ar => (
              <ArtistCard key={ar.id} artist={ar} onSelect={handleSelect} />
            ))}
          </div>
        </div>
      )}
    </>
  )
}
