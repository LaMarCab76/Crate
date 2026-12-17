import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const RENDERER_SRC = resolve(REPO_ROOT, 'electron', 'renderer', 'src')
const SHARED_DIR = resolve(REPO_ROOT, 'shared')

registerHooks({
  resolve(specifier, context, nextResolve) {
    let rewritten = specifier
    if (specifier.startsWith('@renderer/')) {
      rewritten = resolve(RENDERER_SRC, specifier.slice('@renderer/'.length))
    } else if (specifier.startsWith('@shared/')) {
      rewritten = resolve(SHARED_DIR, specifier.slice('@shared/'.length))
    } else if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const baseDir = dirname(fileURLToPath(context.parentURL))
      const candidate = resolve(baseDir, specifier)
      if (!existsSync(candidate) && existsSync(`${candidate}.ts`)) {
        return { url: pathToFileURL(`${candidate}.ts`).href, shortCircuit: true }
      }
    }

    if (rewritten !== specifier) {
      for (const candidate of [rewritten, `${rewritten}.ts`, `${rewritten}.tsx`, resolve(rewritten, 'index.ts')]) {
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true }
        }
      }
    }

    return nextResolve(specifier, context)
  },
})

function makeDbTrack(id, dateAdded, overrides = {}) {
  return {
    id,
    path: `/music/track-${id}.flac`,
    filename: `track-${id}.flac`,
    title: `Track ${id}`,
    artist: 'Artist One',
    album: 'Album One',
    duration: 210,
    format: 'FLAC',
    folder_id: 1,
    file_size: 20_000_000,
    date_modified: dateAdded,
    album_artist: 'Artist One',
    composer: '',
    genre: 'Electronic',
    year: '2026',
    is_favorite: 0,
    play_count: 0,
    last_played_date: null,
    rating: null,
    track_number: id,
    total_tracks: 10,
    disc_number: 1,
    total_discs: 1,
    compilation: 0,
    release_date: null,
    original_release_date: null,
    bpm: null,
    musical_key: null,
    media_type: null,
    sort_title: null,
    sort_artist: null,
    sort_album: null,
    sort_album_artist: null,
    bitrate: 1000000,
    sample_rate: 44100,
    channels: 2,
    codec: 'flac',
    bit_depth: 16,
    artwork_data: null,
    artwork_path: null,
    date_added: dateAdded,
    is_duplicate: 0,
    primary_track_id: null,
    duplicate_group_id: null,
    extended_metadata: null,
    album_id: 10,
    artist_id: 20,
    genre_id: 30,
    r128_integrated_loudness: null,
    state_updated_at: null,
    provider: 'local',
    drive_id: null,
    item_id: null,
    etag: null,
    remote_path: null,
    quickxor_hash: null,
    ...overrides,
  }
}

function makeDbAlbum(id = 10) {
  return {
    id,
    title: 'Album One',
    normalized_name: 'album one',
    sort_name: 'album one',
    album_artist: 'Artist One',
    year: '2026',
    release_type: 'Album',
    record_label: null,
    disc_count: 1,
    musicbrainz_album_id: null,
    release_date: null,
    musicbrainz_release_group_id: null,
    barcode: null,
    catalog_number: null,
    release_country: null,
    track_count: 2,
    total_duration: 420,
    is_compilation: 0,
    artwork_data: null,
    artwork_path: null,
    date_added: '2026-01-01T00:00:00.000Z',
    is_favorite: 0,
    state_updated_at: null,
  }
}

function makeDbArtist(id = 20) {
  return {
    id,
    name: 'Artist One',
    normalized_name: 'artist one',
    sort_name: 'artist one',
    musicbrainz_artist_id: null,
    artist_type: null,
    country: null,
    track_count: 2,
    album_count: 1,
    artwork_data: null,
    artwork_source_type: null,
    artwork_path: null,
    date_added: '2026-01-01T00:00:00.000Z',
    is_favorite: 0,
    state_updated_at: null,
  }
}

function makeDbPlaylist(id = 40) {
  return {
    id,
    name: 'Favorites Mix',
    description: null,
    created_date: '2026-01-01T00:00:00.000Z',
    modified_date: '2026-01-01T00:00:00.000Z',
    track_count: 1,
    total_duration: 210,
    custom_artwork_data: null,
    color_scheme: null,
    is_favorite: 0,
    sort_order: 0,
    is_smart: 0,
    date_last_played: null,
    play_count: 0,
  }
}

const {
  useLibraryStore,
  applyLibraryChangedDelta,
  initializeLibraryListeners,
} = await import('./libraryStore.ts')
const { usePlaybackStore } = await import('./playbackStore.ts')
const { useQueueStore } = await import('./queueStore.ts')

function installMockWindow(dbTracks, opts = {}) {
  let libraryChangedListener = null
  let fftListener = null
  const trackCalls = []
  let refreshFetchCount = 0

  const albums = opts.albums ?? [makeDbAlbum(10)]
  const artists = opts.artists ?? [makeDbArtist(20)]
  const playlists = opts.playlists ?? [makeDbPlaylist(40)]
  const playlistTracks = opts.playlistTracks ?? (dbTracks.length > 0 ? [dbTracks[0]] : [])

  const sortedTracks = [...dbTracks].sort((a, b) => {
    const byDate = b.date_added.localeCompare(a.date_added)
    return byDate !== 0 ? byDate : b.id - a.id
  })

  globalThis.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    api: {
      library: {
        tracks: async req => {
          trackCalls.push({ ...req })
          const limit = req?.limit ?? 2000
          if (req?.afterDateAdded != null) {
            const afterDate = req.afterDateAdded
            const afterId = req.afterId
            const filtered = sortedTracks.filter(row => {
              if (row.date_added < afterDate) return true
              if (row.date_added === afterDate && afterId != null) return row.id < afterId
              return false
            })
            return filtered.slice(0, limit)
          }
          const offset = req?.offset ?? 0
          return sortedTracks.slice(offset, offset + limit)
        },
        trackCount: async () => {
          refreshFetchCount += 1
          return sortedTracks.length
        },
        albums: async () => albums,
        artists: async () => artists,
        genres: async () => [{ id: 30, name: 'Electronic', normalized_name: 'electronic', sort_name: 'electronic', style: null, track_count: sortedTracks.length, date_added: '2026-01-01T00:00:00.000Z' }],
        playlists: async () => playlists,
        playlistTracks: async () => playlistTracks,
        folders: async () => [],
        onImportProgress: () => () => {},
        onImportComplete: () => () => {},
        onLibraryChanged: handler => {
          libraryChangedListener = handler
          return () => {
            if (libraryChangedListener === handler) libraryChangedListener = null
          }
        },
      },
      queue: {
        load: async () => ({ trackIds: [], currentIndex: -1, shuffle: false, repeat: 'off' }),
        save: async () => {},
      },
      audio: {
        getStatus: async () => ({
          status: 'stopped',
          positionSec: 0,
          streamInfo: null,
          streamSource: 'none',
          bufferedBytes: null,
          totalBytes: null,
          bufferedSec: null,
          bufferComplete: false,
          volume: 1,
          currentPath: null,
        }),
        onFft: handler => {
          fftListener = handler
          return () => {
            if (fftListener === handler) fftListener = null
          }
        },
        setFftMode: async () => {},
      },
    },
  }

  return {
    trackCalls,
    getRefreshFetchCount: () => refreshFetchCount,
    emitLibraryChanged: event => libraryChangedListener?.(event),
    emitFft: payload => fftListener?.(payload),
  }
}

test('delta library:changed events patch tracks, albums, albumsById, artists, playlists, playback & queue without calling refresh()', async () => {
  const prevWindow = globalThis.window
  const tracks = [
    makeDbTrack(1, '2026-01-02T00:00:00.000Z', { play_count: 3, is_favorite: 0 }),
    makeDbTrack(2, '2026-01-01T00:00:00.000Z', { play_count: 1, is_favorite: 0 }),
  ]
  const env = installMockWindow(tracks)
  try {
    initializeLibraryListeners()
    await useLibraryStore.getState().refresh()
    assert.equal(env.getRefreshFetchCount(), 1)

    const initialTrack1 = useLibraryStore.getState().tracks.find(t => t.dbId === 1)
    assert.ok(initialTrack1)
    usePlaybackStore.setState({ currentTrack: initialTrack1 })
    useQueueStore.setState({ tracks: [initialTrack1], history: [initialTrack1], currentIndex: 0 })

    // 1. track:play delta
    env.emitLibraryChanged({
      reason: 'track:play',
      trackId: 1,
      playCount: 4,
      lastPlayedDate: '2026-04-01T12:00:00.000Z',
    })
    assert.equal(useLibraryStore.getState().tracks.find(t => t.dbId === 1)?.plays, 4)
    assert.equal(useLibraryStore.getState().albumsById.get('a10')?.tracks.find(t => t.dbId === 1)?.plays, 4)
    assert.equal(useLibraryStore.getState().albums[0].tracks.find(t => t.dbId === 1)?.plays, 4)
    assert.equal(useLibraryStore.getState().artists[0].albums[0].tracks.find(t => t.dbId === 1)?.plays, 4)
    assert.equal(useLibraryStore.getState().playlists[0].tracks.find(t => t.dbId === 1)?.plays, 4)
    assert.equal(usePlaybackStore.getState().currentTrack?.plays, 4)
    assert.equal(useQueueStore.getState().tracks[0].plays, 4)
    assert.equal(useQueueStore.getState().history[0].plays, 4)

    // 2. track:favorite delta
    env.emitLibraryChanged({ reason: 'track:favorite', trackId: 1, isFavorite: true })
    assert.equal(useLibraryStore.getState().tracks.find(t => t.dbId === 1)?.loved, true)
    assert.equal(useLibraryStore.getState().albumsById.get('a10')?.tracks.find(t => t.dbId === 1)?.loved, true)
    assert.equal(useLibraryStore.getState().artists[0].albums[0].tracks.find(t => t.dbId === 1)?.loved, true)
    assert.equal(useLibraryStore.getState().playlists[0].tracks.find(t => t.dbId === 1)?.loved, true)
    assert.equal(usePlaybackStore.getState().currentTrack?.loved, true)
    assert.equal(useQueueStore.getState().tracks[0].loved, true)

    // 3. album:favorite delta
    env.emitLibraryChanged({ reason: 'album:favorite', albumId: 10, isFavorite: true })
    assert.equal(useLibraryStore.getState().albumsById.get('a10')?.favorite, true)
    assert.equal(useLibraryStore.getState().albums[0].favorite, true)
    assert.equal(useLibraryStore.getState().artists[0].albums[0].favorite, true)

    // 4. artist:favorite delta
    env.emitLibraryChanged({ reason: 'artist:favorite', artistId: 20, isFavorite: true })
    assert.equal(useLibraryStore.getState().artists[0].favorite, true)

    // Wait past the 200ms refresh debounce and confirm ZERO refresh() calls fired.
    await new Promise(resolve => setTimeout(resolve, 260))
    assert.equal(env.getRefreshFetchCount(), 1, 'delta events must skip full library refresh()')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('structural library:changed events and missing delta IDs fall back to debounced refresh()', async () => {
  const prevWindow = globalThis.window
  const tracks = [makeDbTrack(1, '2026-01-01T00:00:00.000Z')]
  const env = installMockWindow(tracks)
  try {
    initializeLibraryListeners()
    await useLibraryStore.getState().refresh()
    assert.equal(env.getRefreshFetchCount(), 1)

    // Unknown IDs must return false from applyLibraryChangedDelta.
    assert.equal(applyLibraryChangedDelta({ reason: 'track:play', trackId: 999, playCount: 1, lastPlayedDate: null }), false)
    assert.equal(applyLibraryChangedDelta({ reason: 'track:favorite', trackId: 999, isFavorite: true }), false)
    assert.equal(applyLibraryChangedDelta({ reason: 'album:favorite', albumId: 999, isFavorite: true }), false)
    assert.equal(applyLibraryChangedDelta({ reason: 'artist:favorite', artistId: 999, isFavorite: true }), false)
    assert.equal(applyLibraryChangedDelta({ reason: 'import' }), false)
    assert.equal(applyLibraryChangedDelta(undefined), false)

    // Emitting a structural change schedules refresh().
    env.emitLibraryChanged({ reason: 'import' })
    await new Promise(resolve => setTimeout(resolve, 260))
    assert.equal(env.getRefreshFetchCount(), 2, 'structural event must trigger refresh()')

    // Emitting a delta for an unknown track ID also falls back to refresh().
    env.emitLibraryChanged({ reason: 'track:play', trackId: 999, playCount: 2, lastPlayedDate: null })
    await new Promise(resolve => setTimeout(resolve, 260))
    assert.equal(env.getRefreshFetchCount(), 3, 'missing ID delta must fall back to refresh()')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('libraryStore.refresh() paginates library:tracks using keyset cursors instead of OFFSET', async () => {
  const prevWindow = globalThis.window
  // 4,500 tracks across 3 pages (2000 + 2000 + 500), including duplicate date_added timestamps.
  const total = 4_500
  const dbTracks = Array.from({ length: total }, (_, idx) => {
    const id = idx + 1
    // Share timestamps in pairs so (date_added, id) tie-breaking is exercised across page boundaries.
    const dayOffset = Math.floor(idx / 2)
    const ts = new Date(Date.UTC(2020, 0, 1) + dayOffset * 1000).toISOString()
    return makeDbTrack(id, ts)
  })
  const env = installMockWindow(dbTracks)
  try {
    await useLibraryStore.getState().refresh()

    assert.equal(useLibraryStore.getState().tracks.length, total)
    assert.equal(env.trackCalls.length, 3, '4500 tracks should require exactly 3 keyset pages')

    // Page 1: no offset, no cursor.
    assert.deepEqual(env.trackCalls[0], { limit: 2000, orderBy: 'date_added_desc' })

    // Page 2: keyset cursor from last row of page 1 (id 2501 when sorted DESC from 4500..1).
    assert.equal(env.trackCalls[1].offset, undefined, 'keyset page 2 must not send offset')
    assert.equal(env.trackCalls[1].orderBy, 'date_added_desc')
    assert.equal(env.trackCalls[1].afterId, 2501)
    assert.equal(typeof env.trackCalls[1].afterDateAdded, 'string')

    // Page 3: keyset cursor from last row of page 2 (id 501).
    assert.equal(env.trackCalls[2].offset, undefined, 'keyset page 3 must not send offset')
    assert.equal(env.trackCalls[2].afterId, 501)
    assert.equal(typeof env.trackCalls[2].afterDateAdded, 'string')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('fft hub forwards Float32Array payloads without copying', async () => {
  const prevWindow = globalThis.window
  const env = installMockWindow([])
  try {
    const { binsToBands, getLatestFft, subscribeFft } = await import('../utils/fft.ts')
    let received = null
    const off = subscribeFft(bins => { received = bins }, 'mini')
    const incoming = new Float32Array(64)
    incoming.fill(0.5)
    env.emitFft({ bins: incoming })

    assert.equal(getLatestFft(), incoming, 'getLatestFft should retain the Float32Array without copying')
    assert.equal(received, incoming, 'subscribeFft should forward the Float32Array without copying')

    const bands = binsToBands(incoming, 5)
    assert.equal(bands.length, 5)
    for (let i = 0; i < 5; i++) assert.ok(Math.abs(bands[i] - 0.5) < 1e-6)
    off()
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})
