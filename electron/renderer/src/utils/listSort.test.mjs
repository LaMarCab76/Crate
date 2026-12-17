import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  albumMatchesQuery,
  sortAlbums,
  sortArtists,
  sortTracks,
  trackMatchesQuery,
} from './listSort.ts'
import {
  dbToUiAlbum,
  dbToUiArtist,
  dbToUiTrack,
  parseAddedTs,
} from '../stores/adapters.ts'

function dbTrack(overrides) {
  return {
    id: 1,
    folder_id: 1,
    path: '/music/song.flac',
    filename: 'song.flac',
    title: 'Song',
    duration: 200,
    format: 'FLAC',
    codec: 'FLAC',
    bit_depth: 24,
    sample_rate: 96000,
    bitrate: null,
    channels: 2,
    play_count: 0,
    album_id: 1,
    album: 'Album',
    artist_id: 1,
    artist: 'Artist',
    album_artist: 'Artist',
    composer: '',
    year: '2024',
    genre: 'Electronic',
    track_number: 1,
    total_tracks: 10,
    disc_number: 1,
    total_discs: 1,
    compilation: 0,
    date_added: '2025-05-01T10:00:00.000Z',
    date_modified: null,
    is_favorite: 0,
    file_size: 1024,
    bpm: null,
    musical_key: null,
    r128_integrated_loudness: null,
    artwork_path: null,
    provider: 'local',
    ...overrides,
  }
}

function dbAlbum(overrides) {
  return {
    id: 1,
    title: 'Album',
    album_artist: 'Artist',
    year: '2024',
    date_added: '2025-05-01T10:00:00.000Z',
    is_favorite: 0,
    artwork_path: null,
    ...overrides,
  }
}

test('adapters precompute numeric addedTs and dbId on UI tracks and albums', () => {
  const track = dbToUiTrack(dbTrack({ id: 42, date_added: '2025-06-15T12:30:00.000Z' }))
  assert.equal(track.addedTs, Date.parse('2025-06-15T12:30:00.000Z'))
  assert.equal(parseAddedTs(''), 0)
  assert.equal(parseAddedTs('not-a-date'), 0)

  const album = dbToUiAlbum(dbAlbum({ id: 7, date_added: '2025-06-16T00:00:00.000Z' }), [track])
  assert.equal(album.addedTs, Date.parse('2025-06-16T00:00:00.000Z'))
  assert.equal(album.dbId, 7)
})

test('sortTracks and sortAlbums compare precomputed addedTs without calling Date.parse and break ties numerically', () => {
  const sameDate = '2025-05-01T10:00:00.000Z'
  const olderDate = '2024-01-01T00:00:00.000Z'
  const tracks = [
    dbToUiTrack(dbTrack({ id: 10, title: 'Ten', date_added: sameDate })),
    dbToUiTrack(dbTrack({ id: 2, title: 'Two', date_added: sameDate })),
    dbToUiTrack(dbTrack({ id: 3, title: 'Old', date_added: olderDate })),
  ]
  const albums = [
    dbToUiAlbum(dbAlbum({ id: 10, title: 'A10', date_added: sameDate }), []),
    dbToUiAlbum(dbAlbum({ id: 2, title: 'A2', date_added: sameDate }), []),
    dbToUiAlbum(dbAlbum({ id: 3, title: 'Old', date_added: olderDate }), []),
  ]

  const originalParse = Date.parse
  let parseCalls = 0
  Date.parse = (...args) => {
    parseCalls += 1
    return originalParse(...args)
  }
  try {
    const sortedTracksDesc = sortTracks(tracks, 'dateAdded', 'desc')
    assert.deepEqual(sortedTracksDesc.map(t => t.dbId), [2, 10, 3])

    const sortedTracksAsc = sortTracks(tracks, 'dateAdded', 'asc')
    assert.deepEqual(sortedTracksAsc.map(t => t.dbId), [3, 2, 10])

    const sortedAlbumsDesc = sortAlbums(albums, 'dateAdded', 'desc')
    assert.deepEqual(sortedAlbumsDesc.map(a => a.id), ['a2', 'a10', 'a3'])

    assert.equal(parseCalls, 0, 'sorting adapted tracks/albums must not call Date.parse')
  } finally {
    Date.parse = originalParse
  }
})

test('sortTracks falls back to O(N) Date.parse when addedTs is absent', () => {
  const tracks = Array.from({ length: 20 }, (_, i) => ({
    id: `t${i + 1}`,
    dbId: i + 1,
    t: `Track ${i + 1}`,
    artist: 'A',
    albumTitle: 'B',
    genre: 'G',
    plays: 0,
    d: 100,
    no: i + 1,
    added: `2025-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
  }))

  const originalParse = Date.parse
  let parseCalls = 0
  Date.parse = (...args) => {
    parseCalls += 1
    return originalParse(...args)
  }
  try {
    const sorted = sortTracks(tracks, 'dateAdded', 'desc')
    assert.equal(sorted[0].dbId, 20)
    assert.equal(parseCalls, tracks.length, 'fallback should parse each track date at most once')
  } finally {
    Date.parse = originalParse
  }
})

test('sortArtists breaks ties by numeric dbId and query matching handles trimmed queries', () => {
  const artists = [
    { id: 'ar10', dbId: 10, name: 'Same', albums: [], trackCount: 5, favorite: false },
    { id: 'ar2', dbId: 2, name: 'Same', albums: [], trackCount: 5, favorite: false },
  ]
  assert.deepEqual(sortArtists(artists, 'name', 'asc').map(a => a.dbId), [2, 10])

  const track = dbToUiTrack(dbTrack({ title: 'Blue Train', artist: 'John Coltrane', album: 'Blue Train', genre: 'Jazz' }))
  assert.equal(trackMatchesQuery(track, '  coltrane '), true)
  assert.equal(trackMatchesQuery(track, 'rock'), false)

  const album = dbToUiAlbum(dbAlbum({ title: 'Kind of Blue', album_artist: 'Miles Davis' }), [track])
  assert.equal(albumMatchesQuery(album, '  miles  '), true)
  assert.equal(albumMatchesQuery(album, 'metal'), false)
})

test('dbToUiArtist picks freshest album artwork without calling Date.parse when tracks carry addedTs', () => {
  const olderTrack = dbToUiTrack(dbTrack({ id: 1, date_added: '2025-01-01T00:00:00.000Z' }))
  const newerTrack = dbToUiTrack(dbTrack({ id: 2, date_added: '2025-06-01T00:00:00.000Z' }))
  const a1 = dbToUiAlbum(dbAlbum({ id: 1, year: '2024', artwork_path: 'older.jpg' }), [olderTrack])
  const a2 = dbToUiAlbum(dbAlbum({ id: 2, year: '2024', artwork_path: 'newer.jpg' }), [newerTrack])
  const a3 = dbToUiAlbum(dbAlbum({ id: 3, year: '2025', artwork_path: null }), [newerTrack])

  const originalParse = Date.parse
  let parseCalls = 0
  Date.parse = (...args) => {
    parseCalls += 1
    return originalParse(...args)
  }
  try {
    const uiArtist = dbToUiArtist({ id: 1, name: 'Artist', artwork_path: null, is_favorite: 0, track_count: 2 }, [a1, a2, a3])
    assert.equal(uiArtist.artworkPath, 'newer.jpg')
    assert.equal(parseCalls, 0)
  } finally {
    Date.parse = originalParse
  }
})
