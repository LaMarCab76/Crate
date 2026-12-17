// Zustand store backing the library views. Loads tracks/albums/artists from
// the main-process SQLite database on first access and caches them in memory.
// Search runs on demand through the FTS5 IPC channel.

import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import type { Album, Artist, Pattern, Playlist, Track } from '@shared/types/library'
import type { DbFolder, DbTrack } from '@shared/types/db'
import type {
  ImportProgressEvent,
  LibraryChangedEvent,
  ListTracksOpts,
  MetadataCompletionApplyRequest,
  MetadataCompletionApplyResult,
  MetadataCompletionPreview,
  MetadataCompletionTargetsPayload,
  RemoveFolderOptions,
  OriginalAlbumCandidatesResult,
  TrackAlbumMoveApplyResult,
  TrackAlbumMovePreview,
  TrackAlbumMovePreviewRequest,
  TrackMetadataUpdatePayload,
  TrashTracksResult,
} from '@shared/types/ipc-contract'
import {
  dbToUiAlbum,
  dbToUiArtist,
  dbToUiPlaylist,
  dbToUiTrack,
  parseAddedTs,
  type AlbumWithTs,
  type UiGenre,
} from './adapters'
import { usePlaybackStore } from './playbackStore'
import { useQueueStore } from './queueStore'
import { useActivityCenterStore } from './activityCenterStore'
import { useLibraryLocationsStore } from './libraryLocationsStore'
import { runTrackDeletionLifecycle } from '@renderer/utils/trackDeletionLifecycle'
import { useTweakStore } from './settingsStore'
import { buildDisplayedArtists, type ArtistCreditSource } from '@renderer/utils/artistDisplay'

const TRACK_NO_WITHOUT = Number.MAX_SAFE_INTEGER
const DISC_NO_WITHOUT = Number.MAX_SAFE_INTEGER
const UNRESOLVED_ALBUM_PREFIX = 'a-unresolved'
const UNRESOLVED_ALBUM_LABEL = 'Sin álbum detectado'
const SYNTH_PATTERNS: Pattern[] = ['circles', 'sun', 'rays', 'grid', 'wave', 'stripes', 'rings', 'half', 'diag', 'lines']

function normalizeForAlbumId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    || 'unknown'
}

function toSyntheticAlbumId(row: DbTrack): string {
  const key = `${row.folder_id ?? 'folder'}::${normalizeForAlbumId(row.album || 'sin-album')}`
  return `${UNRESOLVED_ALBUM_PREFIX}-${key}`
}

function hashSeed(value: string): number {
  let hash = 0
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash) + value.charCodeAt(i)
    hash |= 0
  }
  return Math.abs(hash)
}

function palette(seed: number): [string, string, string] {
  const hue = seed % 360
  const c0 = `hsl(${hue}, 30%, 12%)`
  const c1 = `hsl(${(hue + 25) % 360}, 35%, 28%)`
  const c2 = `hsl(${(hue + 50) % 360}, 45%, 65%)`
  return [c0, c1, c2]
}

function patternFor(seed: number): Pattern {
  return SYNTH_PATTERNS[seed % SYNTH_PATTERNS.length]
}

function toAlbumDbId(albumUiId: string): number | null {
  if (albumUiId.startsWith(UNRESOLVED_ALBUM_PREFIX)) return null
  const raw = albumUiId.startsWith('a') ? albumUiId.slice(1) : albumUiId
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : null
}

function inferUnresolvedAlbumArtist(tracks: Track[]): string {
  const artists = new Set(tracks.map(t => t.artist).filter(Boolean))
  if (artists.size <= 1) return tracks[0]?.artist || ''
  return 'Various Artists'
}

function buildUnresolvedAlbum(albumId: string, tracks: Track[]): Album {
  const sorted = [...tracks].sort(compareTrackNumberAsc)
  const seed = hashSeed(albumId)
  const title = sorted[0]?.albumTitle || UNRESOLVED_ALBUM_LABEL
  const genre = sorted[0]?.genre || ''
  const year = sorted[0]?.year || 0
  const added = latestTrackAddedDateInAlbum(tracks)
  const album: AlbumWithTs = {
    id: albumId,
    title,
    artist: inferUnresolvedAlbumArtist(sorted),
    year,
    added,
    addedTs: parseAddedTs(added),
    seed,
    palette: palette(seed),
    pattern: patternFor(seed),
    genre,
    tracks: sorted,
    artworkPath: sorted[0]?.artworkPath,
  }
  return album
}

function compareTrackNumberAsc(a: Track, b: Track): number {
  const aDisc = a.discNumber != null && a.discNumber > 0 ? a.discNumber : DISC_NO_WITHOUT
  const bDisc = b.discNumber != null && b.discNumber > 0 ? b.discNumber : DISC_NO_WITHOUT
  if (aDisc !== bDisc) return aDisc - bDisc

  const aNo = a.no > 0 ? a.no : TRACK_NO_WITHOUT
  const bNo = b.no > 0 ? b.no : TRACK_NO_WITHOUT
  if (aNo !== bNo) return aNo - bNo

  const byAdded = (a.added || '').localeCompare(b.added || '')
  if (byAdded !== 0) return byAdded

  return (a.dbId ?? 0) - (b.dbId ?? 0)
}

function firstTrackAddedDateInAlbum(tracks: Track[]): string {
  if (tracks.length === 0) return ''
  return tracks[0]?.added || ''
}

function latestTrackAddedDateInAlbum(tracks: Track[]): string {
  return tracks.reduce((latest, track) => {
    if (!track.added) return latest
    return track.added.localeCompare(latest) > 0 ? track.added : latest
  }, '')
}

const LEGACY_ACTIVE_LIBRARY_STORAGE_KEY = 'crate.activeLibraryId'
const LIBRARY_TRACK_PAGE_SIZE = 2_000

// Coalesce broadcasts that arrive while a refresh is hydrating a large
// library. The active pass is allowed to finish, then exactly one fresh pass
// runs against the latest database snapshot.
let libraryRefreshPromise: Promise<void> | null = null
let libraryRefreshRequested = false

function clearLegacyActiveLibraryScope(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(LEGACY_ACTIVE_LIBRARY_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

clearLegacyActiveLibraryScope()

interface LibraryState {
  tracks: Track[]
  albums: Album[]
  albumsById: Map<string, Album>
  artists: Artist[]
  genres: UiGenre[]
  playlists: Playlist[]
  folders: DbFolder[]
  trackCount: number
  loaded: boolean
  loading: boolean
  error: string | null
  importing: ImportProgressEvent | null
  metadataCompletionPrompt: {
    folderId: number
    totalCandidates: number
    trackIds: number[]
  } | null
  refresh(): Promise<void>
  addFolder(token: string): Promise<void>
  removeFolder(id: number, options?: RemoveFolderOptions): Promise<void>
  pickFolder(): Promise<string | null>
  dismissMetadataCompletionPrompt(): void
  deletingTrackIds: Set<number>
  markDeletingTracks(ids: number[]): void
  clearDeletingTracks(ids: number[]): void
  // Tracks that have been optimistically removed from the UI but whose disk
  // deletion has not settled yet. `refresh()` filters these out so an unrelated
  // reload can't resurrect a row mid-deletion.
  pendingTrashIds: Set<number>
  applyOptimisticTrash(ids: number[]): void
  clearPendingTrash(ids: number[]): void
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  tracks: [],
  albums: [],
  albumsById: new Map<string, Album>(),
  artists: [],
  genres: [],
  playlists: [],
  folders: [],
  trackCount: 0,
  loaded: false,
  loading: false,
  error: null,
  importing: null,
  metadataCompletionPrompt: null,
  deletingTrackIds: new Set<number>(),
  pendingTrashIds: new Set<number>(),

  async refresh() {
    if (libraryRefreshPromise) {
      libraryRefreshRequested = true
      return libraryRefreshPromise
    }

    const refreshTask = (async () => {
      do {
        libraryRefreshRequested = false
        set({ loading: true, error: null })
        try {
      const api = window.api.library

      const [dbAlbums, dbArtists, dbGenres, dbPlaylists, dbFolders, count] =
        await Promise.all([
          api.albums(),
          api.artists(),
          api.genres(),
          api.playlists(),
          api.folders(),
          api.trackCount(),
        ])

      const rawDbTracks: DbTrack[] = []
      let afterDateAdded: string | undefined
      let afterId: number | undefined
      let useOffsetFallback = false
      while (rawDbTracks.length < count) {
        const opts: ListTracksOpts = useOffsetFallback
          ? {
              limit: LIBRARY_TRACK_PAGE_SIZE,
              offset: rawDbTracks.length,
              orderBy: 'date_added_desc',
            }
          : afterDateAdded !== undefined
            ? {
                limit: LIBRARY_TRACK_PAGE_SIZE,
                orderBy: 'date_added_desc',
                afterDateAdded,
                afterId,
              }
            : {
                limit: LIBRARY_TRACK_PAGE_SIZE,
                orderBy: 'date_added_desc',
              }
        const page = await api.tracks(opts)
        if (page.length === 0) break
        rawDbTracks.push(...page)
        if (page.length < LIBRARY_TRACK_PAGE_SIZE) break
        const last = page[page.length - 1]
        const nextDateAdded = typeof last?.date_added === 'string' && last.date_added.length > 0
          ? last.date_added
          : undefined
        const nextId = Number.isInteger(last?.id) && last.id > 0 ? last.id : undefined
        if (
          nextDateAdded !== undefined &&
          nextId !== undefined &&
          (nextDateAdded !== afterDateAdded || nextId !== afterId)
        ) {
          afterDateAdded = nextDateAdded
          afterId = nextId
        } else {
          useOffsetFallback = true
        }
      }

      // Drop rows whose disk deletion is still in flight so a reload triggered
      // mid-deletion (e.g. a `library:changed` broadcast) can't resurrect an
      // optimistically removed track before the trash settles.
      const pendingTrash = get().pendingTrashIds
      const dbTracks = pendingTrash.size > 0
        ? rawDbTracks.filter(row => !pendingTrash.has(row.id))
        : rawDbTracks
      const trackCount = Math.max(0, count - (rawDbTracks.length - dbTracks.length))

      const tracks = dbTracks.map(dbToUiTrack)
      const tracksByAlbumId = new Map<string, Track[]>()
      const tracksByArtistId = new Map<number, Track[]>()
      for (let i = 0; i < dbTracks.length; i++) {
        const aid = dbTracks[i].album_id
        const track = (() => {
          if (aid == null) {
            const albumId = toSyntheticAlbumId(dbTracks[i])
            return {
              ...tracks[i],
              albumId,
              albumTitle: tracks[i].albumTitle || UNRESOLVED_ALBUM_LABEL,
            }
          }
          return tracks[i]
        })()
        tracks[i] = track

        const byAlbum = tracksByAlbumId.get(track.albumId) ?? []
        byAlbum.push(track)
        tracksByAlbumId.set(track.albumId, byAlbum)

        const artistId = dbTracks[i].artist_id
        if (artistId == null) continue
        const artistTracks = tracksByArtistId.get(artistId) ?? []
        artistTracks.push(track)
        tracksByArtistId.set(artistId, artistTracks)
      }

      const albumsById = new Map<string, Album>()
      for (const album of dbAlbums) {
        const albumKey = `a${album.id}`
        const albumTracks = tracksByAlbumId.get(albumKey) ?? []
        if (albumTracks.length === 0) continue
        const sortedTracks = [...albumTracks].sort(compareTrackNumberAsc)
        albumsById.set(albumKey, dbToUiAlbum(album, sortedTracks))

        tracksByAlbumId.set(albumKey, sortedTracks)
      }

      const syntheticAlbums: Album[] = [...tracksByAlbumId.entries()]
        .filter(([albumId]) => albumId.startsWith(`${UNRESOLVED_ALBUM_PREFIX}-`))
        .map(([albumId, tracksInAlbum]) => {
          const sorted = [...tracksInAlbum].sort(compareTrackNumberAsc)
          const synthetic = buildUnresolvedAlbum(albumId, sorted)
          albumsById.set(albumId, synthetic)
          return synthetic
        })

      const albumOrderForSongs = [...tracksByAlbumId.entries()]
        .map(([, tracksInAlbum]) => ({
          tracksInAlbum,
          firstTrackAdded: firstTrackAddedDateInAlbum(tracksInAlbum),
        }))
        .sort((a, b) => {
          const byDate = b.firstTrackAdded.localeCompare(a.firstTrackAdded)
          if (byDate !== 0) return byDate

          const aTrackId = a.tracksInAlbum[0]?.dbId ?? 0
          const bTrackId = b.tracksInAlbum[0]?.dbId ?? 0
          return bTrackId - aTrackId
        })

      const orderedTracks = albumOrderForSongs.flatMap(item => item.tracksInAlbum)
      const tracksByDbId = new Map<number, Track>()
      for (const track of tracks) {
        if (track.dbId != null) tracksByDbId.set(track.dbId, track)
      }

      const albums = [
        ...dbAlbums.flatMap(a => {
          const album = albumsById.get(`a${a.id}`)
          return album ? [album] : []
        }),
        ...syntheticAlbums,
      ]
      const albumOrderIndex = new Map<string, number>()
      for (let i = 0; i < albums.length; i++) {
        albumOrderIndex.set(albums[i].id, i)
      }
      const artists = dbArtists.map(ar => {
        const artistTracks = tracksByArtistId.get(ar.id) ?? []
        const seenAlbumIds = new Set<string>()
        const artistAlbums: Album[] = []
        for (const track of artistTracks) {
          if (seenAlbumIds.has(track.albumId)) continue
          seenAlbumIds.add(track.albumId)
          const album = albumsById.get(track.albumId)
          if (album) artistAlbums.push(album)
        }
        if (artistAlbums.length > 1) {
          artistAlbums.sort((a, b) => (albumOrderIndex.get(a.id) ?? 0) - (albumOrderIndex.get(b.id) ?? 0))
        }
        return dbToUiArtist(ar, artistAlbums)
      })

      const playlistTrackRows = await Promise.all(
        dbPlaylists.map(p => api.playlistTracks(p.id).catch(() => [] as DbTrack[])),
      )
      const playlists = dbPlaylists.map((p, i) => {
        const playlistTracks = playlistTrackRows[i].map(row => tracksByDbId.get(row.id) ?? dbToUiTrack(row))
        return dbToUiPlaylist(p, playlistTracks)
      })

      set({
        tracks: orderedTracks,
        albums,
        albumsById,
        artists,
        genres: dbGenres.map(g => ({ id: `g${g.id}`, name: g.name })),
        playlists,
        folders: dbFolders,
        trackCount,
        loaded: true,
        loading: false,
        error: null,
      })
      await useQueueStore.getState().hydrate(orderedTracks)
        } catch (err) {
          set({ loading: false, error: (err as Error).message })
        }
      } while (libraryRefreshRequested)
    })()

    libraryRefreshPromise = refreshTask
    try {
      await refreshTask
    } finally {
      if (libraryRefreshPromise === refreshTask) libraryRefreshPromise = null
    }
  },

  async addFolder(token) {
    await window.api.library.addFolder(token)
    await Promise.all([
      get().refresh(),
      useLibraryLocationsStore.getState().load(),
    ])
  },

  async removeFolder(id, options) {
    await window.api.library.removeFolder(id, options)
    await Promise.all([
      get().refresh(),
      useLibraryLocationsStore.getState().load(),
    ])
  },

  async pickFolder() {
    const result = await window.api.library.pickFolder()
    return result.canceled ? null : result.token
  },

  dismissMetadataCompletionPrompt() {
    set({ metadataCompletionPrompt: null })
  },

  markDeletingTracks(ids) {
    set(s => {
      const next = new Set(s.deletingTrackIds)
      for (const id of ids) next.add(id)
      return { deletingTrackIds: next }
    })
  },

  clearDeletingTracks(ids) {
    set(s => {
      const next = new Set(s.deletingTrackIds)
      for (const id of ids) next.delete(id)
      return { deletingTrackIds: next }
    })
  },

  applyOptimisticTrash(ids) {
    if (ids.length === 0) return
    const idSet = new Set(ids)
    set(s => {
      const tracks = s.tracks.filter(t => t.dbId == null || !idSet.has(t.dbId))
      const removed = s.tracks.length - tracks.length
      const pendingTrashIds = new Set(s.pendingTrashIds)
      for (const id of ids) pendingTrashIds.add(id)
      return {
        tracks,
        pendingTrashIds,
        trackCount: Math.max(0, s.trackCount - removed),
      }
    })
  },

  clearPendingTrash(ids) {
    set(s => {
      const next = new Set(s.pendingTrashIds)
      for (const id of ids) next.delete(id)
      return { pendingTrashIds: next }
    })
  },
}))

interface TrackDeltaPatch {
  plays?: number
  loved?: boolean
}

function patchTrackFields(track: Track, patch: TrackDeltaPatch): Track {
  const playsChanged = patch.plays !== undefined && track.plays !== patch.plays
  const lovedChanged = patch.loved !== undefined && track.loved !== patch.loved
  if (!playsChanged && !lovedChanged) return track
  return {
    ...track,
    ...(playsChanged ? { plays: patch.plays! } : {}),
    ...(lovedChanged ? { loved: patch.loved! } : {}),
  }
}

function patchPlaybackAndQueueTrack(trackId: number, patch: TrackDeltaPatch): void {
  const playbackTrack = usePlaybackStore.getState().currentTrack
  if (playbackTrack?.dbId === trackId) {
    const nextCurrent = patchTrackFields(playbackTrack, patch)
    if (nextCurrent !== playbackTrack) {
      usePlaybackStore.setState({ currentTrack: nextCurrent })
    }
  }

  const queueState = useQueueStore.getState()
  let qTracksChanged = false
  let nextQTracks = queueState.tracks
  for (let i = 0; i < queueState.tracks.length; i++) {
    if (queueState.tracks[i].dbId === trackId) {
      const patched = patchTrackFields(queueState.tracks[i], patch)
      if (patched !== queueState.tracks[i]) {
        if (!qTracksChanged) {
          qTracksChanged = true
          nextQTracks = queueState.tracks.slice()
        }
        nextQTracks[i] = patched
      }
    }
  }

  let qHistoryChanged = false
  let nextQHistory = queueState.history
  for (let i = 0; i < queueState.history.length; i++) {
    if (queueState.history[i].dbId === trackId) {
      const patched = patchTrackFields(queueState.history[i], patch)
      if (patched !== queueState.history[i]) {
        if (!qHistoryChanged) {
          qHistoryChanged = true
          nextQHistory = queueState.history.slice()
        }
        nextQHistory[i] = patched
      }
    }
  }

  if (qTracksChanged || qHistoryChanged) {
    useQueueStore.setState({
      ...(qTracksChanged ? { tracks: nextQTracks } : {}),
      ...(qHistoryChanged ? { history: nextQHistory } : {}),
    })
  }
}

function applyTrackDeltaPatch(trackId: number, patch: TrackDeltaPatch): boolean {
  const state = useLibraryStore.getState()
  const trackIndex = state.tracks.findIndex(t => t.dbId === trackId)
  if (trackIndex < 0) return false

  const existingTrack = state.tracks[trackIndex]
  const updatedTrack = patchTrackFields(existingTrack, patch)
  const tracksChanged = updatedTrack !== existingTrack

  let nextAlbums = state.albums
  let nextAlbumsById = state.albumsById
  let albumsChanged = false
  const updatedAlbumIds = new Map<string, Album>()

  const patchAlbumTracks = (album: Album): Album => {
    const idx = album.tracks.findIndex(t => t.dbId === trackId)
    if (idx < 0) return album
    const prevTrack = album.tracks[idx]
    const nextTrack = patchTrackFields(prevTrack, patch)
    if (nextTrack === prevTrack) return album
    const nextTracks = album.tracks.slice()
    nextTracks[idx] = nextTrack
    return { ...album, tracks: nextTracks }
  }

  const ownerAlbum = state.albumsById.get(existingTrack.albumId)
  if (ownerAlbum) {
    const patchedAlbum = patchAlbumTracks(ownerAlbum)
    if (patchedAlbum !== ownerAlbum) {
      albumsChanged = true
      updatedAlbumIds.set(patchedAlbum.id, patchedAlbum)
      nextAlbumsById = new Map(state.albumsById)
      nextAlbumsById.set(patchedAlbum.id, patchedAlbum)
      nextAlbums = state.albums.map(album => (album.id === patchedAlbum.id ? patchedAlbum : album))
    }
  } else {
    for (let i = 0; i < state.albums.length; i++) {
      const album = state.albums[i]
      const patchedAlbum = patchAlbumTracks(album)
      if (patchedAlbum !== album) {
        if (!albumsChanged) {
          albumsChanged = true
          nextAlbums = state.albums.slice()
          nextAlbumsById = new Map(state.albumsById)
        }
        nextAlbums[i] = patchedAlbum
        nextAlbumsById.set(patchedAlbum.id, patchedAlbum)
        updatedAlbumIds.set(patchedAlbum.id, patchedAlbum)
      }
    }
  }

  let nextArtists = state.artists
  let artistsChanged = false
  if (updatedAlbumIds.size > 0) {
    for (let i = 0; i < state.artists.length; i++) {
      const artist = state.artists[i]
      let artistAlbumsChanged = false
      let nextArtistAlbums = artist.albums
      for (let j = 0; j < artist.albums.length; j++) {
        const replacement = updatedAlbumIds.get(artist.albums[j].id)
        if (replacement && replacement !== artist.albums[j]) {
          if (!artistAlbumsChanged) {
            artistAlbumsChanged = true
            nextArtistAlbums = artist.albums.slice()
          }
          nextArtistAlbums[j] = replacement
        }
      }
      if (artistAlbumsChanged) {
        if (!artistsChanged) {
          artistsChanged = true
          nextArtists = state.artists.slice()
        }
        nextArtists[i] = { ...artist, albums: nextArtistAlbums }
      }
    }
  }

  let nextPlaylists = state.playlists
  let playlistsChanged = false
  for (let i = 0; i < state.playlists.length; i++) {
    const playlist = state.playlists[i]
    let pTracksChanged = false
    let nextPTracks = playlist.tracks
    for (let j = 0; j < playlist.tracks.length; j++) {
      if (playlist.tracks[j].dbId === trackId) {
        const patched = patchTrackFields(playlist.tracks[j], patch)
        if (patched !== playlist.tracks[j]) {
          if (!pTracksChanged) {
            pTracksChanged = true
            nextPTracks = playlist.tracks.slice()
          }
          nextPTracks[j] = patched
        }
      }
    }
    if (pTracksChanged) {
      if (!playlistsChanged) {
        playlistsChanged = true
        nextPlaylists = state.playlists.slice()
      }
      nextPlaylists[i] = { ...playlist, tracks: nextPTracks }
    }
  }

  if (tracksChanged || albumsChanged || artistsChanged || playlistsChanged) {
    const update: Partial<LibraryState> = {}
    if (tracksChanged) {
      const nextTracks = state.tracks.slice()
      nextTracks[trackIndex] = updatedTrack
      update.tracks = nextTracks
    }
    if (albumsChanged) {
      update.albums = nextAlbums
      update.albumsById = nextAlbumsById
    }
    if (artistsChanged) update.artists = nextArtists
    if (playlistsChanged) update.playlists = nextPlaylists
    useLibraryStore.setState(update)
  }

  patchPlaybackAndQueueTrack(trackId, patch)
  return true
}

function applyAlbumFavoriteDelta(albumDbId: number, isFavorite: boolean): boolean {
  const state = useLibraryStore.getState()
  const albumKey = `a${albumDbId}`
  const existingFromMap = state.albumsById.get(albumKey)
  const albumIndex = state.albums.findIndex(album => album.id === albumKey)
  const existing = existingFromMap ?? (albumIndex >= 0 ? state.albums[albumIndex] : undefined)
  if (!existing) return false

  const updatedAlbum = existing.favorite === isFavorite ? existing : { ...existing, favorite: isFavorite }
  const mapNeedsUpdate = existingFromMap !== updatedAlbum
  const listNeedsUpdate = albumIndex >= 0 && state.albums[albumIndex] !== updatedAlbum

  let nextArtists = state.artists
  let artistsChanged = false
  for (let i = 0; i < state.artists.length; i++) {
    const artist = state.artists[i]
    let artistAlbumsChanged = false
    let nextArtistAlbums = artist.albums
    for (let j = 0; j < artist.albums.length; j++) {
      if (artist.albums[j].id === albumKey && artist.albums[j] !== updatedAlbum) {
        if (!artistAlbumsChanged) {
          artistAlbumsChanged = true
          nextArtistAlbums = artist.albums.slice()
        }
        nextArtistAlbums[j] = updatedAlbum
      }
    }
    if (artistAlbumsChanged) {
      if (!artistsChanged) {
        artistsChanged = true
        nextArtists = state.artists.slice()
      }
      nextArtists[i] = { ...artist, albums: nextArtistAlbums }
    }
  }

  if (mapNeedsUpdate || listNeedsUpdate || artistsChanged) {
    const update: Partial<LibraryState> = {}
    if (mapNeedsUpdate) {
      const nextAlbumsById = new Map(state.albumsById)
      nextAlbumsById.set(albumKey, updatedAlbum)
      update.albumsById = nextAlbumsById
    }
    if (listNeedsUpdate) {
      const nextAlbums = state.albums.slice()
      nextAlbums[albumIndex] = updatedAlbum
      update.albums = nextAlbums
    }
    if (artistsChanged) update.artists = nextArtists
    useLibraryStore.setState(update)
  }

  return true
}

function applyArtistFavoriteDelta(artistDbId: number, isFavorite: boolean): boolean {
  const state = useLibraryStore.getState()
  const artistKey = `ar${artistDbId}`
  const artistIndex = state.artists.findIndex(ar => ar.dbId === artistDbId || ar.id === artistKey)
  if (artistIndex < 0) return false
  const existing = state.artists[artistIndex]
  if (existing.favorite === isFavorite) return true
  const nextArtists = state.artists.slice()
  nextArtists[artistIndex] = { ...existing, favorite: isFavorite }
  useLibraryStore.setState({ artists: nextArtists })
  return true
}

/**
 * Applies a typed `library:changed` delta in-place across tracks, albums,
 * albumsById, artists, playlists, playback, and queue state. Returns `true`
 * when handled without needing a full catalog reload; returns `false` for
 * structural/unknown reasons, missing IDs, or when a full refresh is already
 * in flight so the caller falls back to the debounced `refresh()`.
 */
export function applyLibraryChangedDelta(event: LibraryChangedEvent | undefined): boolean {
  if (!event || typeof event !== 'object' || libraryRefreshPromise !== null) return false
  const raw = event as Record<string, unknown>
  switch (raw.reason) {
    case 'track:play': {
      const trackId = raw.trackId
      const playCount = raw.playCount
      const lastPlayedDate = raw.lastPlayedDate
      if (
        typeof trackId !== 'number' || !Number.isInteger(trackId) || trackId <= 0 ||
        typeof playCount !== 'number' || !Number.isFinite(playCount) || playCount < 0 ||
        (lastPlayedDate !== null && lastPlayedDate !== undefined && typeof lastPlayedDate !== 'string')
      ) {
        return false
      }
      return applyTrackDeltaPatch(trackId, { plays: playCount })
    }
    case 'track:favorite': {
      const trackId = raw.trackId
      const isFavorite = raw.isFavorite
      if (
        typeof trackId !== 'number' || !Number.isInteger(trackId) || trackId <= 0 ||
        typeof isFavorite !== 'boolean'
      ) {
        return false
      }
      return applyTrackDeltaPatch(trackId, { loved: isFavorite })
    }
    case 'album:favorite': {
      const albumId = raw.albumId
      const isFavorite = raw.isFavorite
      if (
        typeof albumId !== 'number' || !Number.isInteger(albumId) || albumId <= 0 ||
        typeof isFavorite !== 'boolean'
      ) {
        return false
      }
      return applyAlbumFavoriteDelta(albumId, isFavorite)
    }
    case 'artist:favorite': {
      const artistId = raw.artistId
      const isFavorite = raw.isFavorite
      if (
        typeof artistId !== 'number' || !Number.isInteger(artistId) || artistId <= 0 ||
        typeof isFavorite !== 'boolean'
      ) {
        return false
      }
      return applyArtistFavoriteDelta(artistId, isFavorite)
    }
    default:
      return false
  }
}

// Mutations that don't fit cleanly inside the store creator (they need access
// to window.api but no shared state changes beyond a refresh).
export async function toggleArtistFavorite(artistDbId: number, favorite: boolean): Promise<void> {
  await window.api.artists.setFavorite(artistDbId, favorite)
  // Main emits an `artist:favorite` delta, but flip the local flag immediately
  // so the UI responds without waiting for the round-trip event.
  applyArtistFavoriteDelta(artistDbId, favorite)
}

function applyLocalArtistArtwork(artistDbId: number, artworkPath: string, sourceType: 'album' | 'custom'): void {
  useLibraryStore.setState(state => ({
    artists: state.artists.map(ar => (
      ar.dbId === artistDbId ? { ...ar, artworkPath, artworkSourceType: sourceType } : ar
    )),
  }))
}

export async function setArtistArtworkFromAlbum(
  artistDbId: number,
  albumUiId: string,
): Promise<void> {
  const albumDbId = toAlbumDbId(albumUiId)
  if (!albumDbId || albumDbId <= 0) throw new Error('El álbum elegido no está persistido.')
  const result = await window.api.artists.setArtworkFromAlbum(artistDbId, albumDbId)
  applyLocalArtistArtwork(artistDbId, result.artworkPath, 'album')
}

export async function pickArtistArtwork(artistDbId: number): Promise<boolean> {
  const result = await window.api.artists.pickArtwork(artistDbId)
  if (result.canceled || !result.artworkPath) return false
  applyLocalArtistArtwork(artistDbId, result.artworkPath, 'custom')
  return true
}

export async function resetArtistArtwork(artistDbId: number): Promise<void> {
  await window.api.artists.resetArtwork(artistDbId)
  await useLibraryStore.getState().refresh()
}

export async function toggleAlbumFavorite(albumUiIdOrDbId: string | number, favorite: boolean): Promise<void> {
  const albumDbId =
    typeof albumUiIdOrDbId === 'number'
      ? albumUiIdOrDbId
      : toAlbumDbId(albumUiIdOrDbId)
  if (!albumDbId || albumDbId <= 0) {
    throw new Error('Cannot set favorite for non-persisted album')
  }

  const applyLocalFavorite = (nextFavorite: boolean) => {
    applyAlbumFavoriteDelta(albumDbId, nextFavorite)
  }

  applyLocalFavorite(favorite)
  try {
    await window.api.albums.setFavorite(albumDbId, favorite)
  } catch (error) {
    applyLocalFavorite(!favorite)
    throw error
  }
}

export async function toggleTrackFavorite(trackDbId: number, favorite: boolean): Promise<void> {
  const applyLocalFavorite = (nextFavorite: boolean) => {
    if (!applyTrackDeltaPatch(trackDbId, { loved: nextFavorite })) {
      patchPlaybackAndQueueTrack(trackDbId, { loved: nextFavorite })
    }
  }

  applyLocalFavorite(favorite)
  try {
    await window.api.tracks.setFavorite(trackDbId, favorite)
  } catch (error) {
    applyLocalFavorite(!favorite)
    throw error
  }
}

export async function refreshTrackMetadata(trackDbId: number): Promise<void> {
  await window.api.tracks.refreshMetadata(trackDbId)
}

export async function findMetadataCompletionTargets(
  folderId?: number,
  limit?: number,
): Promise<MetadataCompletionTargetsPayload> {
  return window.api.tracks.findMetadataCompletionTargets(folderId, limit)
}

export async function previewMetadataCompletion(trackDbIds: number[]): Promise<MetadataCompletionPreview> {
  const ids = uniqueTrackDbIds(trackDbIds)
  if (ids.length === 0) {
    return { previewId: '', createdAt: Date.now(), candidates: [] }
  }
  return window.api.tracks.previewMetadataCompletion(ids)
}

function uniqueTrackDbIds(trackDbIds: number[]): number[] {
  return [...new Set(trackDbIds.filter(id => Number.isInteger(id) && id > 0))]
}

async function stopPlaybackIfCurrentTrack(trackDbIds: number[]): Promise<void> {
  const ids = new Set(trackDbIds)
  const currentTrack = usePlaybackStore.getState().currentTrack
  if (currentTrack?.dbId == null || !ids.has(currentTrack.dbId)) return

  await window.api.audio.stop()
  await window.api.audio.clearNext()
  usePlaybackStore.setState({
    status: 'stopped',
    currentTrack: null,
    streamInfo: null,
    positionSec: 0,
    durationSec: 0,
  })
}

function pruneDeletedTracksFromQueue(trackDbIds: number[]): void {
  const ids = new Set(trackDbIds)
  if (ids.size === 0) return

  useQueueStore.setState(state => {
    const current = state.currentIndex >= 0 ? state.tracks[state.currentIndex] : undefined
    const tracks = state.tracks.filter(t => t.dbId == null || !ids.has(t.dbId))
    const currentIndex = current?.dbId != null && ids.has(current.dbId)
      ? -1
      : current
        ? tracks.findIndex(t => t.id === current.id)
        : state.currentIndex

    return {
      tracks,
      currentIndex: Math.max(-1, currentIndex),
      history: state.history.filter(t => t.dbId == null || !ids.has(t.dbId)),
    }
  })

  const currentTrack = usePlaybackStore.getState().currentTrack
  if (currentTrack?.dbId != null && ids.has(currentTrack.dbId)) {
    usePlaybackStore.setState({
      currentTrack: null,
      streamInfo: null,
      positionSec: 0,
      durationSec: 0,
      status: 'stopped',
    })
  }
}

export async function addTracksToPlaylist(playlistDbId: number, trackDbIds: number[]): Promise<void> {
  const ids = uniqueTrackDbIds(trackDbIds)
  if (ids.length === 0) return
  await window.api.library.addToPlaylist(playlistDbId, ids)
  await useLibraryStore.getState().refresh()
}

export async function createPlaylistWithTracks(name: string, trackDbIds: number[]): Promise<void> {
  const cleanName = name.trim()
  if (!cleanName) throw new Error('Playlist name is required.')

  const playlist = await window.api.library.createPlaylist(cleanName)
  const ids = uniqueTrackDbIds(trackDbIds)
  if (ids.length > 0) {
    await window.api.library.addToPlaylist(playlist.id, ids)
  }
  await useLibraryStore.getState().refresh()
}

export async function updateTrackMetadata(
  trackDbId: number,
  payload: TrackMetadataUpdatePayload,
): Promise<void> {
  await updateTracksMetadata([trackDbId], payload)
}

export async function updateTracksMetadata(
  trackDbIds: number[],
  payload: TrackMetadataUpdatePayload,
): Promise<void> {
  const ids = uniqueTrackDbIds(trackDbIds)
  if (ids.length === 0) return
  await stopPlaybackIfCurrentTrack(ids)
  for (const trackDbId of ids) {
    await window.api.tracks.updateMetadata(trackDbId, payload)
  }
  await useLibraryStore.getState().refresh()
}

export async function applyMetadataCompletions(
  payload: MetadataCompletionApplyRequest,
): Promise<MetadataCompletionApplyResult> {
  const ids = uniqueTrackDbIds(payload.selections.map(selection => selection.trackId))
  if (ids.length === 0) return { applied: 0, failed: 0, results: [] }
  await stopPlaybackIfCurrentTrack(ids)
  const result = await window.api.tracks.applyMetadataCompletions(payload)
  await useLibraryStore.getState().refresh()
  if (result.applied > 0) {
    useLibraryStore.setState({ metadataCompletionPrompt: null })
  }
  return result
}

export async function findOriginalAlbums(trackDbId: number): Promise<OriginalAlbumCandidatesResult> {
  return window.api.tracks.findOriginalAlbums(trackDbId)
}

export async function previewTrackAlbumMove(
  payload: TrackAlbumMovePreviewRequest,
): Promise<TrackAlbumMovePreview> {
  return window.api.tracks.previewAlbumMove(payload)
}

export async function applyTrackAlbumMove(
  preview: TrackAlbumMovePreview,
  confirmLowerQualityReplace = false,
): Promise<TrackAlbumMoveApplyResult> {
  await stopPlaybackIfCurrentTrack([preview.source.id])
  const result = await window.api.tracks.applyAlbumMove({ previewId: preview.previewId, confirmLowerQualityReplace })
  await useLibraryStore.getState().refresh()
  return result
}

async function refreshMetadataCompletionPrompt(folderId: number): Promise<void> {
  try {
    const result = await window.api.tracks.findMetadataCompletionTargets(folderId, 24)
    useLibraryStore.setState({
      metadataCompletionPrompt: result.targets.length > 0
        ? {
            folderId,
            totalCandidates: result.totalCandidates,
            trackIds: result.targets.map(target => target.trackId),
          }
        : null,
    })
  } catch {
    useLibraryStore.setState({ metadataCompletionPrompt: null })
  }
}

export async function trashTracks(trackDbIds: number[]): Promise<TrashTracksResult> {
  const ids = uniqueTrackDbIds(trackDbIds)
  if (ids.length === 0) return { trashedTrackIds: [], failed: [] }

  await stopPlaybackIfCurrentTrack(ids)
  const result = await window.api.tracks.trash(ids)
  pruneDeletedTracksFromQueue(result.trashedTrackIds)
  await useLibraryStore.getState().refresh()
  return result
}

export const TRACK_DELETE_ROW_MS = 240
export const TRACK_DELETE_ROW_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)'
// The collapse transition starts ~2 rAF after `markDeletingTracks` (React commit
// + the double requestAnimationFrame in TrackTable), so the `wait` clock leads
// the animation by ~20-40ms. Hold a small buffer before unmounting the row so it
// has fully reached height 0 — otherwise removing it at exactly 240ms pops.
const TRACK_DELETE_SETTLE_MS = TRACK_DELETE_ROW_MS + 64
const TRACK_DELETE_VOLUME_FADE_MS = 130
const TRACK_DELETE_PLAYER_CLOSE_MS = 280

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => window.setTimeout(resolve, ms))
}

function getTrackDeleteVisualDelayMs(): number {
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    return 0
  }
  return TRACK_DELETE_SETTLE_MS
}

function notifyTrashFailures(failed: TrashTracksResult['failed']): void {
  if (failed.length === 0) return
  const first = failed[0]
  useActivityCenterStore.getState().upsert({
    id: `track-trash-failed:${failed.map(f => f.id).sort((a, b) => a - b).join('-')}`,
    category: 'library',
    status: 'error',
    title: failed.length === 1 ? 'No se pudo mover a Papelera' : `${failed.length} temas no se borraron`,
    detail: `${first?.title ?? ''}${first?.error ? ` · ${first.error}` : ''}`,
  })
}

function fadeAudioVolume(fromVol: number, toVol: number, durationMs: number): Promise<void> {
  const start = performance.now()
  return new Promise(resolve => {
    const tick = () => {
      const progress = Math.min(1, (performance.now() - start) / durationMs)
      void window.api.audio.setVolume(fromVol + (toVol - fromVol) * progress)
      if (progress < 1) requestAnimationFrame(tick)
      else resolve()
    }
    requestAnimationFrame(tick)
  })
}

export async function trashTracksWithAnimation(trackDbIds: number[]): Promise<void> {
  const ids = uniqueTrackDbIds(trackDbIds)
  if (ids.length === 0) return
  const idSet = new Set(ids)

  useLibraryStore.getState().markDeletingTracks(ids)

  const currentTrack = usePlaybackStore.getState().currentTrack
  const isPlayingDeleted = currentTrack?.dbId != null && idSet.has(currentTrack.dbId)
  const queueState = useQueueStore.getState()
  const hasNext = isPlayingDeleted && (queueState.currentIndex + 1) < queueState.tracks.length

  const prepareBeforeDelete = async () => {
    if (!isPlayingDeleted) return

    if (hasNext) {
      await useQueueStore.getState().next()
      return
    }

    const originalVol = usePlaybackStore.getState().volume
    await fadeAudioVolume(originalVol, 0, TRACK_DELETE_VOLUME_FADE_MS)
    await window.api.audio.stop()
    await window.api.audio.clearNext()
    usePlaybackStore.setState({
      status: 'stopped',
      currentTrack: null,
      streamInfo: null,
      positionSec: 0,
      durationSec: 0,
    })
    // Restore engine volume so the next playback session isn't silent.
    await window.api.audio.setVolume(originalVol)
    await delay(TRACK_DELETE_PLAYER_CLOSE_MS)
  }

  const { settled } = runTrackDeletionLifecycle({
    visualDelayMs: getTrackDeleteVisualDelayMs(),
    wait: delay,
    prepareBeforeDelete,
    // Remove the rows from the in-memory library the instant the collapse
    // animation finishes — the list settles without waiting on the drive.
    settleUi: () => useLibraryStore.getState().applyOptimisticTrash(ids),
    deleteTracks: () => window.api.tracks.trash(ids),
    afterDelete: result => {
      pruneDeletedTracksFromQueue(result.trashedTrackIds)
      notifyTrashFailures(result.failed)
    },
    // Reconcile against the DB once the disk settles: tracks that failed to
    // trash are still in the DB and reappear; successfully trashed ones stay
    // gone. Clear `pendingTrashIds` first so the refresh restores the failures.
    reconcile: () => {
      const store = useLibraryStore.getState()
      store.clearPendingTrash(ids)
      store.clearDeletingTracks(ids)
      return store.refresh()
    },
  })

  // Only wait for the UI to settle; the disk trash + reconcile run in the
  // background and must never block the caller (or the deletion animation).
  await settled
}

let libraryListenerCleanups: Array<() => void> | null = null

export function initializeLibraryListeners(): void {
  if (typeof window === 'undefined' || !window.api?.library) return
  if (libraryListenerCleanups) {
    for (const off of libraryListenerCleanups) off()
    libraryListenerCleanups = null
  }
  let refreshDebounce: number | undefined
  const scheduleRefresh = () => {
    if (refreshDebounce) window.clearTimeout(refreshDebounce)
    refreshDebounce = window.setTimeout(() => {
      // Skip while deletion animations are in progress; trashTracksWithAnimation
      // triggers the refresh itself after animations complete.
      if (useLibraryStore.getState().deletingTrackIds.size > 0) return
      void useLibraryStore.getState().refresh()
    }, 200)
  }

  const offProgress = window.api.library.onImportProgress(payload => {
    useLibraryStore.setState({ importing: payload })
  })
  const offComplete = window.api.library.onImportComplete(payload => {
    useLibraryStore.setState({ importing: null })
    scheduleRefresh()
    void refreshMetadataCompletionPrompt(payload.folderId)
  })
  const offChanged = window.api.library.onLibraryChanged(event => {
    if (applyLibraryChangedDelta(event)) return
    scheduleRefresh()
  })
  libraryListenerCleanups = [
    offProgress,
    offComplete,
    offChanged,
    () => {
      if (refreshDebounce) window.clearTimeout(refreshDebounce)
    },
  ]
}

initializeLibraryListeners()

if (typeof import.meta !== 'undefined' && (import.meta as { hot?: { dispose: (cb: () => void) => void } }).hot) {
  (import.meta as { hot: { dispose: (cb: () => void) => void } }).hot.dispose(() => {
    if (libraryListenerCleanups) {
      for (const off of libraryListenerCleanups) off()
      libraryListenerCleanups = null
    }
  })
}

export function useTracks(): Track[] {
  return useLibraryStore(s => s.tracks)
}
export function useAlbums(): Album[] {
  return useLibraryStore(s => s.albums)
}
export function useArtists(): Artist[] {
  return useLibraryStore(s => s.artists)
}

// Visible library views always represent the full local library. Source-folder
// management stays in Preferences and device sync settings, not the sidebar.
export function useVisibleTracks(): Track[] {
  return useLibraryStore(s => s.tracks)
}
export function useVisibleAlbums(): Album[] {
  return useLibraryStore(s => s.albums)
}
interface VisibleArtistsCacheEntry {
  artistsRef: Artist[]
  albumsRef: Album[]
  source: ArtistCreditSource
  list: Artist[]
  byId: Map<string, Artist>
}

let visibleArtistsCache: VisibleArtistsCacheEntry | null = null

function getVisibleArtistsEntry(
  artists: Artist[],
  albums: Album[],
  source: ArtistCreditSource,
): VisibleArtistsCacheEntry {
  if (
    visibleArtistsCache &&
    visibleArtistsCache.artistsRef === artists &&
    visibleArtistsCache.albumsRef === albums &&
    visibleArtistsCache.source === source
  ) {
    return visibleArtistsCache
  }
  const list = buildDisplayedArtists(artists, albums, source)
  const byId = new Map<string, Artist>()
  for (const artist of list) byId.set(artist.id, artist)
  visibleArtistsCache = { artistsRef: artists, albumsRef: albums, source, list, byId }
  return visibleArtistsCache
}

export function useVisibleArtists(): Artist[] {
  const artists = useLibraryStore(s => s.artists)
  const albums = useLibraryStore(s => s.albums)
  const source = useTweakStore(s => s.tweak.artistCreditSource)
  return getVisibleArtistsEntry(artists, albums, source).list
}

export const useDeletingTrackIds = (): Set<number> => useLibraryStore(s => s.deletingTrackIds)

// Memoize filtered favorites by source-array identity so subscribers don't
// re-run `filter` on every store notification — the lists only need to be
// recomputed when the underlying artists/tracks array reference changes.
const favoriteArtistsCache = new WeakMap<Artist[], Artist[]>()
const favoriteTracksCache = new WeakMap<Track[], Track[]>()

export function useFavoriteArtists(): Artist[] {
  return useLibraryStore(useShallow(s => {
    const cached = favoriteArtistsCache.get(s.artists)
    if (cached) return cached
    const computed = s.artists.filter(ar => ar.favorite)
    favoriteArtistsCache.set(s.artists, computed)
    return computed
  }))
}

export function useFavoriteTracks(): Track[] {
  return useLibraryStore(useShallow(s => {
    const cached = favoriteTracksCache.get(s.tracks)
    if (cached) return cached
    const computed = s.tracks.filter(t => t.loved)
    favoriteTracksCache.set(s.tracks, computed)
    return computed
  }))
}

export function useGenres(): UiGenre[] {
  return useLibraryStore(s => s.genres)
}
export function usePlaylists(): Playlist[] {
  return useLibraryStore(s => s.playlists)
}
export function useFolders(): DbFolder[] {
  return useLibraryStore(s => s.folders)
}
export function useTrackCount(): number {
  return useLibraryStore(s => s.trackCount)
}
export function useLibraryLoaded(): boolean {
  return useLibraryStore(s => s.loaded)
}
export function useImporting(): ImportProgressEvent | null {
  return useLibraryStore(s => s.importing)
}

export function useMetadataCompletionPrompt(): LibraryState['metadataCompletionPrompt'] {
  return useLibraryStore(s => s.metadataCompletionPrompt)
}

export function useAlbumByUiId(uiId: string | undefined): Album | undefined {
  return useLibraryStore(s => (uiId ? s.albumsById.get(uiId) : undefined))
}

export function useArtistByUiId(uiId: string | undefined): Artist | undefined {
  const artists = useLibraryStore(s => s.artists)
  const albums = useLibraryStore(s => s.albums)
  const source = useTweakStore(s => s.tweak.artistCreditSource)
  if (!uiId) return undefined
  return getVisibleArtistsEntry(artists, albums, source).byId.get(uiId)
}
