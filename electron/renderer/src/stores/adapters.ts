// Maps DB-shape rows from the main process to the UI-shape types currently
// consumed by views and components. The UI types pre-date the data layer, so
// for now we adapt at the store boundary rather than refactor every view.

import type { DbAlbum, DbArtist, DbGenre, DbPlaylist, DbTrack } from '@shared/types/db'
import type {
  Album,
  Artist,
  Pattern,
  Playlist,
  PlaylistKind,
  Track,
} from '@shared/types/library'

// UI-level genre type — not exported from the design types so we declare it here.
export interface UiGenre {
  id: string
  name: string
}

export type TrackWithTs = Track & { addedTs?: number }
export type AlbumWithTs = Album & { addedTs?: number; dbId?: number }

export function parseAddedTs(value: string | null | undefined): number {
  if (!value) return 0
  const ts = Date.parse(value)
  return Number.isNaN(ts) ? 0 : ts
}

const PATTERNS: Pattern[] = ['circles', 'sun', 'rays', 'grid', 'wave', 'stripes', 'rings', 'half', 'diag', 'lines']

// Deterministic palette + pattern from any seed — keeps procedural artwork
// stable across renders even before we have real cover art on disk.
function palette(seed: number): [string, string, string] {
  const hue = seed * 37 % 360
  const c0 = `hsl(${hue}, 30%, 12%)`
  const c1 = `hsl(${(hue + 25) % 360}, 35%, 28%)`
  const c2 = `hsl(${(hue + 50) % 360}, 45%, 65%)`
  return [c0, c1, c2]
}

function toAlbumId(albumId: string): number {
  const rawId = albumId.startsWith('a') ? albumId.slice(1) : albumId
  const parsed = Number.parseInt(rawId, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function latestTrackAdded(album: Album): number {
  let max = Number.MIN_SAFE_INTEGER
  for (const track of album.tracks) {
    if (!track.added) continue
    const cached = (track as TrackWithTs).addedTs
    const ts = typeof cached === 'number' && Number.isFinite(cached) ? cached : Date.parse(track.added)
    if (!Number.isNaN(ts) && ts > max) max = ts
  }
  return max
}

export function sortAlbumsByFreshness(albums: readonly Album[]): Album[] {
  if (albums.length <= 1) return [...albums]
  const decorated = albums.map(album => ({
    album,
    latestTrackTs: latestTrackAdded(album),
    albumId: toAlbumId(album.id),
  }))
  decorated.sort((a, b) => {
    const yearDiff = b.album.year - a.album.year
    if (yearDiff !== 0) return yearDiff
    if (a.latestTrackTs !== b.latestTrackTs) return b.latestTrackTs - a.latestTrackTs
    return b.albumId - a.albumId
  })
  return decorated.map(entry => entry.album)
}

function pickFreshestAlbumArtwork(albums: readonly Album[]): string | undefined {
  let bestAlbum: Album | null = null
  let bestTrackTs: number | null = null
  let bestAlbumId: number | null = null
  for (const album of albums) {
    if (!album.artworkPath) continue
    if (!bestAlbum) {
      bestAlbum = album
      bestTrackTs = null
      bestAlbumId = null
      continue
    }
    if (album.year !== bestAlbum.year) {
      if (album.year > bestAlbum.year) {
        bestAlbum = album
        bestTrackTs = null
        bestAlbumId = null
      }
      continue
    }
    if (bestTrackTs === null) bestTrackTs = latestTrackAdded(bestAlbum)
    const trackTs = latestTrackAdded(album)
    if (trackTs !== bestTrackTs) {
      if (trackTs > bestTrackTs) {
        bestAlbum = album
        bestTrackTs = trackTs
        bestAlbumId = null
      }
      continue
    }
    if (bestAlbumId === null) bestAlbumId = toAlbumId(bestAlbum.id)
    const albumId = toAlbumId(album.id)
    if (albumId > bestAlbumId) {
      bestAlbum = album
      bestTrackTs = trackTs
      bestAlbumId = albumId
    }
  }
  return bestAlbum?.artworkPath
}
function patternFor(seed: number): Pattern {
  return PATTERNS[seed % PATTERNS.length]
}

// Build the "quality" string the CodecStrip component expects. Examples:
//   FLAC 24-bit / 96 kHz → "24/96"
//   ALAC 16-bit / 44.1   → "ALAC"
//   AAC 256 kbps         → "AAC 256"
//   MP3 320 kbps         → "320 kbps"
function buildQualityString(t: DbTrack): string {
  const codec = (t.codec ?? t.format ?? '').toUpperCase()
  const lossless = codec === 'FLAC' || codec === 'ALAC' || codec === 'WAV' || codec === 'AIFF'
  if (codec === 'FLAC' && t.bit_depth && t.sample_rate) {
    return `${t.bit_depth}/${Math.round(t.sample_rate / 1000)}`
  }
  if (codec === 'ALAC' || (lossless && t.bit_depth === 16)) {
    return 'ALAC'
  }
  if (codec === 'AAC' || codec === 'M4A') {
    const kbps = t.bitrate ? Math.round(t.bitrate / 1000) : 256
    return `AAC ${kbps}`
  }
  if (codec === 'MP3') {
    const kbps = t.bitrate ? Math.round(t.bitrate / 1000) : 320
    return `${kbps} kbps`
  }
  if (t.bit_depth && t.sample_rate) {
    return `${t.bit_depth}/${Math.round(t.sample_rate / 1000)}`
  }
  return codec || 'AUDIO'
}

function inferFormat(t: DbTrack): Track['fmt'] {
  const fmt = (t.format ?? '').toUpperCase()
  switch (fmt) {
    case 'FLAC':
    case 'MP3':
    case 'M4A':
    case 'WAV':
    case 'AIFF':
    case 'OGG':
    case 'OPUS':
    case 'APE':
    case 'DSF':
    case 'DFF':
      return fmt
    default:
      return fmt || 'AUDIO'
  }
}

export function dbToUiTrack(t: DbTrack): Track {
  const addedTs = parseAddedTs(t.date_added)
  const track: TrackWithTs = {
    id: `t${t.id}`,
    dbId: t.id,
    folderId: t.folder_id,
    path: t.path,
    filename: t.filename,
    t: t.title,
    d: t.duration,
    fmt: inferFormat(t),
    q: buildQualityString(t),
    plays: t.play_count,
    albumId: t.album_id != null ? `a${t.album_id}` : `a-${t.album}`,
    albumTitle: t.album,
    artist: t.artist,
    artistId: t.artist_id != null ? `ar${t.artist_id}` : `ar-${t.artist}`,
    albumArtist: t.album_artist,
    composer: t.composer,
    year: parseInt(t.year || `${new Date(addedTs || t.date_added).getFullYear()}`, 10) || 0,
    genre: t.genre,
    no: t.track_number ?? 0,
    totalTracks: t.total_tracks,
    discNumber: t.disc_number,
    totalDiscs: t.total_discs,
    compilation: t.compilation === 1,
    added: t.date_added,
    addedTs,
    dateModified: t.date_modified,
    loved: t.is_favorite === 1,
    fileSize: t.file_size,
    bpm: t.bpm,
    musicalKey: t.musical_key,
    codec: t.codec,
    bitrate: t.bitrate,
    sampleRate: t.sample_rate,
    channels: t.channels,
    bitDepth: t.bit_depth,
    loudness: t.r128_integrated_loudness ?? null,
    artworkPath: t.artwork_path ?? undefined,
    provider: t.provider,
  }
  return track
}

export function dbToUiAlbum(a: DbAlbum, tracks: Track[] = []): Album {
  const seed = a.id || 1
  // Prefer the album's own artwork_path, but fall back to the first track's
  // artwork — embedded covers are usually identical across an album anyway.
  const firstTrackArt = tracks.find(t => t.artworkPath)?.artworkPath
  const album: AlbumWithTs = {
    id: `a${a.id}`,
    dbId: a.id,
    title: a.title,
    artist: a.album_artist ?? '',
    year: parseInt(a.year ?? '0', 10) || 0,
    added: a.date_added,
    addedTs: parseAddedTs(a.date_added),
    seed,
    palette: palette(seed),
    pattern: patternFor(seed),
    genre: tracks[0]?.genre ?? '',
    tracks,
    favorite: a.is_favorite === 1,
    artworkPath: a.artwork_path ?? firstTrackArt,
  }
  return album
}

export function dbToUiArtist(ar: DbArtist, albums: Album[] = []): Artist {
  const latestArt = ar.artwork_path ? undefined : pickFreshestAlbumArtwork(albums)
  const seed = ar.id || 1
  return {
    id: `ar${ar.id}`,
    dbId: ar.id,
    name: ar.name,
    albums,
    seed,
    palette: palette(seed),
    pattern: patternFor(seed),
    artworkPath: ar.artwork_path ?? latestArt,
    artworkSourceType: ar.artwork_source_type ?? undefined,
    favorite: ar.is_favorite === 1,
    trackCount: ar.track_count,
  }
}

export function dbToUiGenre(g: DbGenre): UiGenre {
  return { id: `g${g.id}`, name: g.name }
}

export function dbToUiPlaylist(p: DbPlaylist, tracks: Track[] = []): Playlist {
  return {
    id: `p${p.id}`,
    name: p.name,
    count: p.track_count,
    kind: (p.is_smart === 1 ? 'smart' : 'manual') satisfies PlaylistKind,
    icon: p.is_smart === 1 ? 'sparkle' : 'note',
    desc: p.description ?? undefined,
    tracks,
  }
}
