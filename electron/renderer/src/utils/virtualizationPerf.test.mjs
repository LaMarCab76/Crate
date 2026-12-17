import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
}

const useVirtualRows = read('./useVirtualRows.ts')
const useVirtualGrid = read('./useVirtualGrid.ts')
const trackTable = read('../components/TrackTable.tsx')
const artwork = read('../components/Artwork.tsx')
const sourceBadge = read('../components/SourceBadge.tsx')
const albumsView = read('../views/AlbumsView.tsx')
const artistsView = read('../views/ArtistsView.tsx')
const genresView = read('../views/GenresView.tsx')
const artistView = read('../views/ArtistView.tsx')
const deviceLibraryView = read('../views/DeviceLibraryView.tsx')
const duplicateReviewView = read('../views/DuplicateReviewView.tsx')
const searchView = read('../views/SearchView.tsx')
const libraryView = read('../views/LibraryView.tsx')
const playlistView = read('../views/PlaylistView.tsx')

test('useVirtualRows bails out when the computed window is unchanged and supports an enabled gate', () => {
  assert.match(useVirtualRows, /function sameWindow\(a: VirtualWindow, b: VirtualWindow\)/)
  assert.match(useVirtualRows, /setWin\(prev => \(sameWindow\(prev, next\) \? prev : next\)\)/)
  assert.match(useVirtualRows, /enabled = true/)
  assert.match(useVirtualRows, /if \(!enabled\) \{[\s\S]*?return\n\s*\}/)
})

test('TrackTable memoizes TrackRow, gates album subscription on showArt, and avoids scroll-time measurement', () => {
  assert.match(trackTable, /const TrackRow = memo\(function TrackRow/)
  assert.match(trackTable, /useLibraryStore\(s => \(showArt \? s\.albums : EMPTY_ALBUMS\)\)/)
  assert.doesNotMatch(trackTable, /\buseAlbums\(\)/)
  assert.match(trackTable, /VIRTUALIZE_ROW_THRESHOLD = 40/)
  assert.match(trackTable, /useVirtualRows\(\s*tracks\.length,\s*rowHeight,\s*10,\s*shouldVirtualize/)
  // Row height measurement happens in an effect (mount/density/resize), not inside a per-row ref callback.
  assert.doesNotMatch(trackTable, /if \(k === 0\) measureRow\(el\)/)
})

test('Artwork uses memo, lazy async decoding, thumbnail width hints, and useId SVG gradients', () => {
  assert.match(artwork, /export const Artwork = memo\(function Artwork/)
  assert.match(artwork, /eager\?: boolean/)
  assert.match(artwork, /loading=\{loading\}/)
  assert.match(artwork, /decoding="async"/)
  assert.match(artwork, /\?w=\$\{size > 256 \? 512 : 256\}/)
  assert.match(artwork, /useId\(\)/)
  assert.match(artwork, /const id = `g\$\{seed\}-\$\{pat\}-\$\{uid\}`/)
})

test('SourceBadge memoizes and caches location lookups by id without allocating a Set per render', () => {
  assert.match(sourceBadge, /export const SourceBadge = memo\(/)
  assert.match(sourceBadge, /locationsByIdCache = new WeakMap/)
  assert.doesNotMatch(sourceBadge, /new Set\(/)
  assert.doesNotMatch(sourceBadge, /locations\.find\(/)
})

test('AlbumsView, ArtistsView, GenresView and ArtistView virtualize large collections and memoize cards/derived stats', () => {
  assert.match(useVirtualGrid, /export function useVirtualGrid\(/)
  assert.match(useVirtualGrid, /export function useVirtualVariableRows\(/)

  assert.match(albumsView, /useVirtualGrid\(/)
  assert.match(albumsView, /const AlbumCard = memo\(/)
  assert.match(albumsView, /albumFolderIdsCache = new WeakMap/)
  assert.doesNotMatch(albumsView, /al\.tracks\.map\(track => track\.folderId\)/)

  assert.match(artistsView, /useVirtualGrid\(/)
  assert.match(artistsView, /const ArtistCard = memo\(/)
  assert.match(artistsView, /artistFolderIdsCache = new WeakMap/)
  assert.doesNotMatch(artistsView, /ar\.albums\.flatMap\(/)

  assert.match(genresView, /useVirtualVariableRows\(/)
  assert.match(genresView, /const GenreAlbumCard = memo\(/)

  assert.match(artistView, /const allTracks = useMemo\(/)
  assert.match(artistView, /const totalPlays = useMemo\(/)
  assert.match(artistView, /const ArtistAlbumBlock = memo\(/)
  assert.match(artistView, /useVirtualGrid\(/)
})

test('DeviceLibraryView isolates playback subscriptions to RockboxThemeMiniPreview and virtualizes tables', () => {
  const mainComponent = deviceLibraryView.slice(deviceLibraryView.indexOf('export function DeviceLibraryView'))
  const miniPreview = deviceLibraryView.slice(
    deviceLibraryView.indexOf('function RockboxThemeMiniPreview'),
    deviceLibraryView.indexOf('function RockboxThemeCard'),
  )
  assert.doesNotMatch(mainComponent, /usePlaybackStore/, 'DeviceLibraryView root must not subscribe to playback ticks')
  assert.match(miniPreview, /usePlaybackStore\(s => s\.positionSec\)/, 'RockboxThemeMiniPreview owns playback ticks')
  assert.match(deviceLibraryView, /useVirtualRows\(/)
  assert.doesNotMatch(deviceLibraryView, /tracks\.slice\(0, 500\)/, 'TrackRows should virtualize all tracks instead of truncating at 500')
})

test('DuplicateReviewView virtualizes candidate rows and isolates audition progress ticks', () => {
  const mainComponent = duplicateReviewView.slice(duplicateReviewView.indexOf('export function DuplicateReviewView'))
  const auditionControls = duplicateReviewView.slice(
    duplicateReviewView.indexOf('function DuplicateAuditionControls'),
    duplicateReviewView.indexOf('const DuplicateTrackCard'),
  )
  assert.doesNotMatch(mainComponent, /useDuplicateStore\(state => state\.audition\)/, 'DuplicateReviewView root must not subscribe to audition ticks')
  assert.match(auditionControls, /useDuplicateStore\(state => state\.audition\)/, 'DuplicateAuditionControls isolates audition ticks')
  assert.match(duplicateReviewView, /useVirtualRows\(/)
  assert.match(duplicateReviewView, /const DuplicateCandidateRow = memo\(/)
})

test('SearchView memoizes adapters and batches albumTracks fetches; list views defer queries and memoize durations', () => {
  assert.match(searchView, /const tracks = useMemo\(\(\) => results\.tracks\.map\(dbToUiTrack\)/)
  assert.match(searchView, /const albums = useMemo\(/)
  assert.match(searchView, /const artists = useMemo\(\(\) => results\.artists\.map\(a => dbToUiArtist\(a\)\)/)
  assert.match(searchView, /ALBUM_TRACK_BATCH_SIZE/)

  for (const [name, src] of [
    ['LibraryView', libraryView],
    ['PlaylistView', playlistView],
    ['AlbumsView', albumsView],
    ['ArtistsView', artistsView],
    ['GenresView', genresView],
  ]) {
    assert.match(src, /useDeferredValue\(prefs\.query\)/, `${name} should defer contextual search queries`)
  }
  assert.match(libraryView, /const totalDur = useMemo\(/)
  assert.match(playlistView, /const total = useMemo\(/)
})
