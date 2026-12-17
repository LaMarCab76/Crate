import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import type { Album, Track } from '@shared/types/library'
import { useVirtualRows } from '@renderer/utils/useVirtualRows'
import { Artwork } from './Artwork'
import { CodecStrip } from './CodecStrip'
import { EQBars } from './EQBars'
import { Icon } from './Icon'
import { fmtFileSize, fmtTime } from '@renderer/utils/format'
import {
  TRACK_DELETE_ROW_EASE,
  TRACK_DELETE_ROW_MS,
  toggleTrackFavorite,
  useDeletingTrackIds,
  useLibraryStore,
} from '@renderer/stores/libraryStore'
import { useTweakStore } from '@renderer/stores/settingsStore'
import { useQueueStore } from '@renderer/stores/queueStore'
import { usePlaybackStore } from '@renderer/stores/playbackStore'
import { useTrackActions } from './MediaActions'
import { SourceBadge } from './SourceBadge'

const VIRTUALIZE_ROW_THRESHOLD = 40
const EMPTY_ALBUMS: Album[] = []
const EMPTY_ALBUM_MAP = new Map<string, Album>()
const albumByIdCache = new WeakMap<Album[], Map<string, Album>>()

function getAlbumByIdMap(albums: Album[]): Map<string, Album> {
  if (albums.length === 0) return EMPTY_ALBUM_MAP
  let map = albumByIdCache.get(albums)
  if (!map) {
    map = new Map<string, Album>()
    for (let i = 0; i < albums.length; i++) {
      const album = albums[i]
      map.set(album.id, album)
    }
    albumByIdCache.set(albums, map)
  }
  return map
}

export interface TrackTableProps {
  tracks: Track[]
  playbackTracks?: Track[]
  showArt?: boolean
  showAlbum?: boolean
  showFmt?: boolean
  showSize?: boolean
  showPlays?: boolean
  showPath?: boolean
  showTrackNo?: boolean
  showSource?: boolean
  // Tighter, fixed row height — used by art-less listings (album/artist tracks)
  // so they don't read like the full-height library/playlist rows.
  compact?: boolean
  onRefreshMetadata?: (track: Track) => void
}

interface DiscTrackGroup {
  key: string
  label: string
  discNumber: number | null
  tracks: Track[]
}

function normalizedDiscNumber(track: Track): number | null {
  return track.discNumber != null && track.discNumber > 0 ? track.discNumber : null
}

function buildDiscTrackGroups(tracks: Track[]): DiscTrackGroup[] {
  const validDiscs = [...new Set(tracks.map(normalizedDiscNumber).filter((disc): disc is number => disc != null))]
  if (validDiscs.length <= 1) return []

  const groups = new Map<string, DiscTrackGroup>()
  for (const track of tracks) {
    const discNumber = normalizedDiscNumber(track)
    const key = discNumber == null ? 'unknown' : String(discNumber)
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        label: discNumber == null ? 'Sin disco' : `Disco ${discNumber}`,
        discNumber,
        tracks: [],
      }
      groups.set(key, group)
    }
    group.tracks.push(track)
  }

  return [...groups.values()].sort((a, b) => {
    if (a.discNumber == null && b.discNumber == null) return 0
    if (a.discNumber == null) return 1
    if (b.discNumber == null) return -1
    return a.discNumber - b.discNumber
  })
}

export function DiscGroupedTrackTable({ tracks, ...props }: TrackTableProps) {
  const groups = useMemo(() => buildDiscTrackGroups(tracks), [tracks])
  if (groups.length === 0) return <TrackTable tracks={tracks} {...props} />

  return (
    <div className="disc-track-groups">
      {groups.map(group => (
        <section className="disc-track-section" key={group.key}>
          <div className="disc-track-heading">{group.label}</div>
          <TrackTable
            {...props}
            tracks={group.tracks}
            playbackTracks={tracks}
          />
        </section>
      ))}
    </div>
  )
}

interface TrackRowProps {
  track: Track
  index: number
  isCurrent: boolean
  isPlaying: boolean
  isDeleting: boolean
  album?: Album
  showArt: boolean
  showAlbum: boolean
  showFmt: boolean
  showSize: boolean
  showPlays: boolean
  showPath: boolean
  showTrackNo: boolean
  showSource: boolean
  showRefreshAction: boolean
  registerRowRef: (dbId: number, el: HTMLTableRowElement | null) => void
  onContextMenu: (e: ReactMouseEvent<HTMLTableRowElement>, track: Track) => void
  onPlayTrack: (track: Track) => void
  onTogglePlay: () => void
  onRefreshMetadata: (track: Track) => void
}

const TrackRow = memo(function TrackRow({
  track: t,
  index,
  isCurrent,
  isPlaying,
  isDeleting,
  album,
  showArt,
  showAlbum,
  showFmt,
  showSize,
  showPlays,
  showPath,
  showTrackNo,
  showSource,
  showRefreshAction,
  registerRowRef,
  onContextMenu,
  onPlayTrack,
  onTogglePlay,
  onRefreshMetadata,
}: TrackRowProps) {
  const dbId = t.dbId
  const rowRef = useCallback((el: HTMLTableRowElement | null) => {
    if (dbId != null) registerRowRef(dbId, el)
  }, [dbId, registerRowRef])

  const pathValue = t.path ?? ''
  const canRefresh = dbId != null && t.provider !== 'onedrive'
  const displayTrackNumber = showTrackNo ? (t.no || index + 1) : null
  const className = isCurrent
    ? (isDeleting ? 'playing deleting' : 'playing')
    : (isDeleting ? 'deleting' : '')

  return (
    <tr
      ref={rowRef}
      className={className}
      onContextMenu={e => onContextMenu(e, t)}
      onDoubleClick={() => onPlayTrack(t)}
    >
      <td className={`num${!isCurrent && dbId != null ? ' has-like' : ''}`}>
        {isCurrent ? (
          // Now playing: live EQ bars (pause on hover) or a play button
          // while paused.
          <button
            type="button"
            className="tbl-icon-btn track-now"
            title={isPlaying ? 'Pause' : 'Play'}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            onClick={e => {
              e.stopPropagation()
              onTogglePlay()
            }}
            onDoubleClick={e => e.stopPropagation()}
          >
            {isPlaying ? (
              <>
                <EQBars />
                {/* Wrapped: Icon sets an inline display, so the
                    hover swap toggles this span instead. */}
                <span className="track-now-pause"><Icon name="pause" size={13} /></span>
              </>
            ) : (
              <Icon name="play" size={13} />
            )}
          </button>
        ) : (
          <>
            <span className="track-index">{displayTrackNumber}</span>
            {dbId != null && (
              <button
                type="button"
                className="tbl-icon-btn track-like"
                onClick={e => {
                  e.stopPropagation()
                  void toggleTrackFavorite(dbId, !t.loved)
                }}
                onDoubleClick={e => e.stopPropagation()}
                title={t.loved ? 'Remove from favorites' : 'Mark as favorite'}
              >
                <Icon name={t.loved ? 'heartF' : 'heart'} size={13} />
              </button>
            )}
          </>
        )}
      </td>
      {showArt && (
        <td className="art">
          <div className="mini-art">
            <Artwork album={album} size={64} radius={0} />
          </div>
        </td>
      )}
      <td className="title">
        <span className="title-main">{t.t}</span>
        {showAlbum && <span className="title-sub">{t.artist}</span>}
      </td>
      {showAlbum && <td className="sec">{t.albumTitle}</td>}
      {showPath && <td className="path" title={t.path}>{pathValue}</td>}
      {showSource && <td className="source"><SourceBadge folderId={t.folderId} provider={t.provider} compact /></td>}
      {showPlays && <td className="plays">{t.plays}</td>}
      {showFmt && <td className="fmt"><CodecStrip track={t} compact /></td>}
      {showSize && <td className="size">{fmtFileSize(t.fileSize)}</td>}
      <td className="dur">{fmtTime(t.d)}</td>
      {showRefreshAction && (
        <td className="actions">
          <button
            type="button"
            className="tbl-icon-btn"
            onClick={e => {
              e.stopPropagation()
              if (canRefresh) onRefreshMetadata(t)
            }}
            onDoubleClick={e => e.stopPropagation()}
            title="Actualizar metadatos"
            disabled={!canRefresh}
          >
            <Icon name="rotate" size={13} />
          </button>
        </td>
      )}
    </tr>
  )
})

export function TrackTable({
  tracks,
  playbackTracks = tracks,
  showArt = false,
  showAlbum = true,
  showFmt = true,
  showSize = false,
  showPlays = true,
  showPath = false,
  showTrackNo = false,
  showSource = true,
  compact = false,
  onRefreshMetadata,
}: TrackTableProps) {
  // Only subscribe to albums and build the lookup map when artwork is shown.
  const albums = useLibraryStore(s => (showArt ? s.albums : EMPTY_ALBUMS))
  const albumById = useMemo(
    () => (showArt ? getAlbumByIdMap(albums) : EMPTY_ALBUM_MAP),
    [showArt, albums],
  )
  const deletingIds = useDeletingTrackIds()
  const rowRefs = useRef(new Map<number, HTMLTableRowElement>())
  const animatedRowsRef = useRef(new Map<number, { row: HTMLTableRowElement; cells: HTMLTableCellElement[] }>())

  // Collapse-to-zero animation for deleted rows. CSS alone can't shrink table
  // row layout space, so we drive height + cell height + cell padding with JS
  // transitions. Each <td>'s height must be locked and transitioned to 0
  // alongside the <tr>; otherwise the cell content keeps the row at its
  // natural content height and the row only "half-collapses", which causes a
  // visible jump when the row is finally removed from the DOM.
  // The <tr> cannot be animated reliably with pure CSS-only transitions in every
  // table layout, so we lock geometry in one frame and apply the animated state
  // in the next frame to avoid mid-frame style thrash.
  useEffect(() => {
    const restoreRowDeletionAnimation = (row: HTMLTableRowElement, cells: HTMLTableCellElement[]) => {
      for (const td of cells) {
        td.style.transition = ''
        td.style.height = ''
        td.style.paddingTop = ''
        td.style.paddingBottom = ''
        td.style.overflow = ''
        td.style.boxSizing = ''
      }
      row.style.transition = ''
      row.style.height = ''
      row.style.opacity = ''
      row.style.removeProperty('--track-delete-row-duration')
      row.style.removeProperty('--track-delete-row-ease')
      row.removeAttribute('data-animating')
    }

    for (const [dbId, animated] of animatedRowsRef.current) {
      if (deletingIds.has(dbId)) continue
      restoreRowDeletionAnimation(animated.row, animated.cells)
      animatedRowsRef.current.delete(dbId)
    }

    if (deletingIds.size === 0) return

    for (const dbId of deletingIds) {
      const row = rowRefs.current.get(dbId)
      if (!row || row.dataset.animating === 'true' || animatedRowsRef.current.has(dbId)) continue
      row.dataset.animating = 'true'

      const h = row.getBoundingClientRect().height
      const cells = Array.from(row.cells)
      animatedRowsRef.current.set(dbId, { row, cells })
      cells.forEach(td => {
        const cs = window.getComputedStyle(td)
        td.style.boxSizing = 'border-box'
        td.style.height = `${td.getBoundingClientRect().height}px`
        td.style.paddingTop = cs.paddingTop
        td.style.paddingBottom = cs.paddingBottom
        td.style.overflow = 'hidden'
      })
      row.style.height = `${h}px`
      // Force layout flush so the browser registers the locked values.
      void row.offsetHeight

      row.style.setProperty('--track-delete-row-duration', `${TRACK_DELETE_ROW_MS}ms`)
      row.style.setProperty('--track-delete-row-ease', TRACK_DELETE_ROW_EASE)
      row.style.opacity = '1'

      let finished = false
      const finalize = () => {
        if (finished) return
        finished = true
        row.style.height = '0'
        row.style.opacity = '0'
        cells.forEach(td => {
          td.style.height = '0'
          td.style.paddingTop = '0'
          td.style.paddingBottom = '0'
        })
      }

      const cleanupTransition = () => {
        row.removeEventListener('transitionend', onTransitionEnd)
        window.clearTimeout(fallback)
        finalize()
      }

      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== row || event.propertyName !== 'height') return
        cleanupTransition()
      }

      const fallback = window.setTimeout(cleanupTransition, TRACK_DELETE_ROW_MS + 80)
      row.addEventListener('transitionend', onTransitionEnd, { once: true })

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          row.style.height = '0'
          row.style.opacity = '0'
          cells.forEach(td => {
            td.style.transition = `height var(--track-delete-row-duration) var(--track-delete-row-ease), padding-top var(--track-delete-row-duration) var(--track-delete-row-ease), padding-bottom var(--track-delete-row-duration) var(--track-delete-row-ease)`
            td.style.height = '0'
            td.style.paddingTop = '0'
            td.style.paddingBottom = '0'
          })
          row.style.transition = `height var(--track-delete-row-duration) var(--track-delete-row-ease), opacity var(--track-delete-row-duration) var(--track-delete-row-ease)`
        })
      })
    }
  }, [deletingIds])

  const playNow = useQueueStore(s => s.playNow)
  const togglePlay = useQueueStore(s => s.togglePlay)
  const playingId = usePlaybackStore(s => s.currentTrack?.id)
  const playing = usePlaybackStore(s => s.status === 'playing')
  const showRefreshAction = onRefreshMetadata != null
  const trackActions = useTrackActions()

  // Stabilize handlers so React.memo on TrackRow never busts across renders.
  const playbackTracksRef = useRef(playbackTracks)
  playbackTracksRef.current = playbackTracks
  const openTrackMenuRef = useRef(trackActions.openTrackMenu)
  openTrackMenuRef.current = trackActions.openTrackMenu
  const refreshMetadataRef = useRef(onRefreshMetadata)
  refreshMetadataRef.current = onRefreshMetadata

  const registerRowRef = useCallback((dbId: number, el: HTMLTableRowElement | null) => {
    if (el) rowRefs.current.set(dbId, el)
    else rowRefs.current.delete(dbId)
  }, [])

  const handleRowContextMenu = useCallback((e: ReactMouseEvent<HTMLTableRowElement>, track: Track) => {
    openTrackMenuRef.current(e, track)
  }, [])

  const handlePlayTrack = useCallback((track: Track) => {
    void playNow(track, playbackTracksRef.current)
  }, [playNow])

  const handleTogglePlay = useCallback(() => {
    void togglePlay()
  }, [togglePlay])

  const handleRefreshMetadata = useCallback((track: Track) => {
    refreshMetadataRef.current?.(track)
  }, [])

  // Every row (and the sticky header) is its own CSS grid with this template,
  // so the column set stays aligned without table layout. The now-playing row
  // box comes from the shared --gl-current-* glass tokens.
  const tableStyle = useMemo(() => {
    const columns = [
      '36px',
      ...(showArt ? ['calc(var(--tbl-art) + 14px)'] : []),
      'minmax(0, 1.35fr)',
      ...(showAlbum ? ['minmax(0, 1fr)'] : []),
      ...(showPath ? ['minmax(0, 1.4fr)'] : []),
      ...(showSource ? ['minmax(112px, 0.5fr)'] : []),
      ...(showPlays ? ['52px'] : []),
      ...(showFmt ? ['190px'] : []),
      ...(showSize ? ['72px'] : []),
      '60px',
      ...(showRefreshAction ? ['44px'] : []),
    ]
    return { '--tbl-cols': columns.join(' ') } as CSSProperties
  }, [showArt, showAlbum, showPath, showSource, showPlays, showFmt, showSize, showRefreshAction])

  // Row virtualization. Small tables (<= 40 rows, e.g. album/artist listings)
  // skip ResizeObserver and scroll listeners entirely. For larger tables we
  // measure one real row once per density/viewport change (never on scroll).
  const shouldVirtualize = tracks.length > VIRTUALIZE_ROW_THRESHOLD
  const density = useTweakStore(s => (shouldVirtualize && !compact ? s.tweak.density : 'regular'))
  const [measuredRowH, setMeasuredRowH] = useState(0)
  const rowHeight = measuredRowH || (compact ? 40 : 56)
  const { setBody: setVirtualBody, window: vwin } = useVirtualRows(
    tracks.length,
    rowHeight,
    10,
    shouldVirtualize,
  )
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null)
  const setBody = useCallback((el: HTMLTableSectionElement | null) => {
    tbodyRef.current = el
    setVirtualBody(el)
  }, [setVirtualBody])

  const hasTracks = tracks.length > 0
  useEffect(() => {
    if (!shouldVirtualize || !hasTracks) return
    const measure = () => {
      const tbody = tbodyRef.current
      if (!tbody) return
      const firstRow = tbody.querySelector<HTMLTableRowElement>('tr:not([aria-hidden])')
      if (!firstRow) return
      const h = firstRow.offsetHeight
      if (h > 0) setMeasuredRowH(prev => (prev === h ? prev : h))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [shouldVirtualize, hasTracks, compact, density])

  const colCount =
    3 + [showArt, showAlbum, showPath, showSource, showPlays, showFmt, showSize, showRefreshAction].filter(Boolean).length

  const visibleTracks = shouldVirtualize ? tracks.slice(vwin.start, vwin.end) : tracks
  const startIndex = shouldVirtualize ? vwin.start : 0

  return (
    <>
      <table className={`tbl${compact ? ' compact' : ''}`} style={tableStyle}>
        <thead>
          <tr>
            <th className="num">{showTrackNo ? '#' : null}</th>
            {showArt && <th className="art" />}
            <th className="title">Title</th>
            {showAlbum && <th>Album</th>}
            {showPath && <th className="path">Ruta</th>}
            {showSource && <th className="source">Fuente</th>}
            {showPlays && <th className="plays">Plays</th>}
            {showFmt && <th className="fmt">Format</th>}
            {showSize && <th className="size">Size</th>}
            <th className="dur">Time</th>
            {showRefreshAction && <th className="actions" />}
          </tr>
        </thead>
        <tbody ref={setBody}>
          {vwin.padTop > 0 && (
            <tr aria-hidden style={{ height: vwin.padTop, background: 'none' }}>
              <td colSpan={colCount} style={{ height: vwin.padTop, padding: 0, border: 0 }} />
            </tr>
          )}
          {visibleTracks.map((t, k) => {
            const i = startIndex + k
            const isCurrent = t.id === playingId
            const isDeleting = t.dbId != null && deletingIds.has(t.dbId)
            return (
              <TrackRow
                key={t.id}
                track={t}
                index={i}
                isCurrent={isCurrent}
                isPlaying={isCurrent && playing}
                isDeleting={isDeleting}
                album={showArt ? albumById.get(t.albumId) : undefined}
                showArt={showArt}
                showAlbum={showAlbum}
                showFmt={showFmt}
                showSize={showSize}
                showPlays={showPlays}
                showPath={showPath}
                showTrackNo={showTrackNo}
                showSource={showSource}
                showRefreshAction={showRefreshAction}
                registerRowRef={registerRowRef}
                onContextMenu={handleRowContextMenu}
                onPlayTrack={handlePlayTrack}
                onTogglePlay={handleTogglePlay}
                onRefreshMetadata={handleRefreshMetadata}
              />
            )
          })}
          {vwin.padBottom > 0 && (
            <tr aria-hidden style={{ height: vwin.padBottom, background: 'none' }}>
              <td colSpan={colCount} style={{ height: vwin.padBottom, padding: 0, border: 0 }} />
            </tr>
          )}
        </tbody>
      </table>
      {trackActions.elements}
    </>
  )
}
