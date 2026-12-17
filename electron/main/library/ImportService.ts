import { basename, extname } from 'node:path'
import { getDatabase } from '../db/database'
import type { Repos } from '../db/repositories'
import { getRepos } from '../db/repositories'
import { normalizeName } from '../db/repositories/normalize'
import {
  readTrackMetadata,
  serializeTrackExtendedMetadata,
  type TrackMetadata,
} from './MetadataExtractor'
import { parseArtistName } from './ArtistNameParser'
import { broadcast } from '../ipc/events'
import { createThrottledBroadcaster } from '../ipc/throttle'
import { getLibraryBackup } from '../services/LibraryBackup'
import { getLibraryWorkerClient } from '../workers/LibraryWorkerClient'
import { lufsFromReplayGain } from '@shared/constants/leveler'
import type { DbFolder, DbTrackInsert } from '@shared/types/db'
import { collectLibraryFiles } from './libraryFileCollector'
import {
  canonicalLibraryRoot,
  findOverlappingLibraryRoot,
  requireCurrentLocalLibraryFolder,
  requirePathInsideLocalLibrary,
} from './libraryRootGuards'
import { assertLibraryLocationMigrationUnlocked } from '../library-migration/locationLocks'

const FALLBACK_METADATA_CONCURRENCY = 8
const WRITE_BATCH_SIZE = 150

import { AUDIO_EXTENSIONS, isAudioPath } from './audioExtensions'

export { AUDIO_EXTENSIONS, isAudioPath }

export async function collectAudioFiles(root: string): Promise<string[]> {
  return collectLibraryFiles(root, name => isAudioPath(name))
}

// Same walk rules as collectAudioFiles (skip dotfiles + symlinks) but yields the
// .lrc sidecar files. Used by the orphan-lyrics cleanup pass.
export async function collectLrcFiles(root: string): Promise<string[]> {
  return collectLibraryFiles(root, name => extname(name).toLowerCase() === '.lrc')
}

export function buildTrackInsert(
  md: TrackMetadata,
  path: string,
  folderId: number,
  albumId: number,
  artistId: number,
  genreId: number | null,
): DbTrackInsert {
  return {
    path,
    filename: basename(path),
    title: md.title,
    artist: md.artist,
    album: md.album,
    duration: md.duration,
    format: md.format,
    folder_id: folderId,
    file_size: md.fileSize ?? null,
    date_modified: md.dateModified,
    album_artist: md.albumArtist,
    composer: md.composer,
    genre: md.genre,
    year: md.year,
    is_favorite: 0,
    play_count: 0,
    last_played_date: null,
    rating: null,
    track_number: md.trackNumber,
    total_tracks: md.totalTracks,
    disc_number: md.discNumber,
    total_discs: md.totalDiscs,
    compilation: md.isCompilation ? 1 : 0,
    release_date: md.releaseDate,
    original_release_date: md.originalReleaseDate,
    bpm: md.bpm,
    musical_key: md.musicalKey,
    media_type: md.mediaType,
    sort_title: null,
    sort_artist: null,
    sort_album: null,
    sort_album_artist: null,
    bitrate: md.bitrate,
    sample_rate: md.sampleRate,
    channels: md.channels,
    codec: md.codec,
    bit_depth: md.bitDepth,
    artwork_data: null,
    artwork_path: md.artwork?.filename ?? null,
    date_added: new Date().toISOString(),
    is_duplicate: 0,
    primary_track_id: null,
    duplicate_group_id: null,
    extended_metadata: serializeTrackExtendedMetadata(md),
    album_id: albumId,
    artist_id: artistId,
    genre_id: genreId,
    // Seed the volume-leveler loudness from the file's ReplayGain track tag
    // (gain to the -18 LUFS reference → absolute LUFS). Untagged files stay null
    // and get an estimate from the playback analysis at play time instead.
    r128_integrated_loudness: lufsFromReplayGain(md.replayGainTrack),
    state_updated_at: null,
    provider: 'local',
    drive_id: null,
    item_id: null,
    etag: null,
    remote_path: null,
    quickxor_hash: null,
  }
}

function hasAlbumReleaseEnrichment(md: TrackMetadata): boolean {
  return (
    md.isCompilation ||
    md.releaseTypes.length > 0 ||
    md.musicbrainzAlbumId != null ||
    md.musicbrainzReleaseGroupId != null ||
    md.releaseDate != null
  )
}

async function runSlidingPool<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const total = items.length
  if (total === 0) return
  const slots = Math.min(Math.max(1, Math.floor(concurrency)), total)
  let nextIndex = 0
  const worker = async (): Promise<void> => {
    while (nextIndex < total) {
      const idx = nextIndex++
      await fn(items[idx])
    }
  }
  await Promise.all(Array.from({ length: slots }, () => worker()))
}

export interface AddFolderResult {
  folder: DbFolder
  startedScan: boolean
}

export class ImportService {
  private repos: Repos
  private scanning = new Set<number>()
  private throttle = createThrottledBroadcaster(120)

  constructor() {
    this.repos = getRepos()
  }

  async addFolder(path: string): Promise<AddFolderResult> {
    const canonicalPath = await canonicalLibraryRoot(path)
    const registered = await Promise.all(this.repos.folders.listAll()
      .filter(folder => folder.provider === 'local')
      .map(async folder => ({
      ...folder,
      path: await canonicalLibraryRoot(folder.path).catch(() => folder.path),
    })))
    const overlap = findOverlappingLibraryRoot(canonicalPath, registered)
    if (overlap?.exact) {
      const folder = this.repos.folders.getById(overlap.folder.id)!
      return { folder, startedScan: !this.scanning.has(folder.id) }
    }
    if (overlap) {
      throw new Error(
        `La carpeta se solapa con la biblioteca registrada "${overlap.folder.name}" (${overlap.folder.path}).`,
      )
    }
    const name = basename(canonicalPath) || canonicalPath
    const folder = this.repos.folders.add(canonicalPath, name)
    if (this.scanning.has(folder.id)) return { folder, startedScan: false }
    return { folder, startedScan: true }
  }

  async scan(folderId: number, folderPath: string): Promise<void> {
    assertLibraryLocationMigrationUnlocked(folderId, 'la importación local')
    if (this.scanning.has(folderId)) return
    const folder = this.repos.folders.getById(folderId)
    if (!folder || folder.provider !== 'local' || folder.role !== 'library' || folder.path !== folderPath) {
      throw new Error(`Folder ${folderId} is not a local library`)
    }
    this.scanning.add(folderId)

    try {
      this.throttle.emit('library:import:progress', true, {
        folderId, scanned: 0, imported: 0, total: 0, phase: 'discovering',
      })

      const files = await collectAudioFiles(folderPath)
      const total = files.length

      // Discovery yielded; verify folder authority before querying or writing.
      requireCurrentLocalLibraryFolder(folder, this.repos.folders.getById(folderId))

      // Single query for existing folder paths replaces per-file N+1 getByPath().
      const existingPaths = new Set(this.repos.tracks.getByFolder(folderId).map(t => t.path))
      const fresh = files.filter(f => !existingPaths.has(f))

      let scanned = total - fresh.length
      let imported = 0
      let pendingWrites: Array<{ path: string; md: TrackMetadata }> = []
      const db = getDatabase()

      const flushWrites = (): void => {
        if (pendingWrites.length === 0) return
        const batch = pendingWrites
        pendingWrites = []

        requireCurrentLocalLibraryFolder(folder, this.repos.folders.getById(folderId))
        const artistIds = new Map<string, number>()
        const albumIds = new Map<string, number>()
        const enrichedAlbums = new Set<string>()
        const genreIds = new Map<string, number>()

        const tx = db.transaction((items: Array<{ path: string; md: TrackMetadata }>) => {
          for (const { path: file, md } of items) {
            if (existingPaths.has(file)) continue
            try {
              const parsedArtist = parseArtistName(md.artist)
              const artistName = parsedArtist.primary || md.artist
              const artistKey = normalizeName(artistName)
              let artistId = artistIds.get(artistKey)
              if (artistId === undefined) {
                artistId = this.repos.artists.getOrCreate(artistName).id
                artistIds.set(artistKey, artistId)
              }

              const albumArtist = md.albumArtist ?? null
              const albumYear = md.year || null
              const albumKey = JSON.stringify([normalizeName(md.album), albumArtist, albumYear])
              let albumId = albumIds.get(albumKey)
              if (albumId === undefined) {
                albumId = this.repos.albums.getOrCreate(md.album, albumArtist, albumYear).id
                albumIds.set(albumKey, albumId)
              }

              if (hasAlbumReleaseEnrichment(md)) {
                const enrichKey = JSON.stringify([
                  albumId,
                  md.releaseTypes,
                  md.isCompilation,
                  md.musicbrainzAlbumId,
                  md.musicbrainzReleaseGroupId,
                  md.releaseDate,
                ])
                if (!enrichedAlbums.has(enrichKey)) {
                  this.repos.albums.enrichReleaseMetadata(albumId, md)
                  enrichedAlbums.add(enrichKey)
                }
              }

              let genreId: number | null = null
              if (md.genre) {
                const genreKey = normalizeName(md.genre)
                const cachedGenre = genreIds.get(genreKey)
                if (cachedGenre !== undefined) {
                  genreId = cachedGenre
                } else {
                  genreId = this.repos.genres.getOrCreate(md.genre).id
                  genreIds.set(genreKey, genreId)
                }
              }

              const row = buildTrackInsert(md, file, folderId, albumId, artistId, genreId)
              const insertedId = this.repos.tracks.insert(row)
              existingPaths.add(file)
              if (insertedId !== 0) imported += 1
            } catch (err) {
              console.warn(`[import] skip ${file}:`, (err as Error).message)
            }
          }
        })

        tx(batch)
        this.throttle.emit('library:import:progress', false, {
          folderId, scanned, imported, total, phase: 'writing',
        })
      }

      if (fresh.length > 0) {
        let authorityError: Error | null = null
        try {
          await getLibraryWorkerClient().parseMetadata(
            fresh,
            (file, md, error) => {
              if (authorityError) return
              if (error || !md) {
                console.warn(`[import] skip ${file}:`, error ?? 'metadata read failed')
              } else {
                pendingWrites.push({ path: file, md })
                if (pendingWrites.length >= WRITE_BATCH_SIZE) {
                  try {
                    flushWrites()
                  } catch (err) {
                    pendingWrites = []
                    authorityError = err instanceof Error ? err : new Error(String(err))
                    return
                  }
                }
              }
              scanned += 1
              this.throttle.emit('library:import:progress', false, {
                folderId, scanned, imported, total, phase: 'scanning',
              })
            },
          )
          if (authorityError) throw authorityError
          flushWrites()
        } catch (err) {
          if (authorityError) throw authorityError
          // Flush any valid items streamed before a worker failure, then finish
          // remaining files via bounded-concurrent in-main extraction.
          flushWrites()
          console.warn(
            `[import] worker parse failed for folder ${folderId}, using in-main path: ${err instanceof Error ? err.message : String(err)}`,
          )
          const remaining = fresh.filter(f => !existingPaths.has(f))
          scanned = total - remaining.length
          try {
            await runSlidingPool(remaining, FALLBACK_METADATA_CONCURRENCY, async file => {
              try {
                const md = await readTrackMetadata(file)
                pendingWrites.push({ path: file, md })
                if (pendingWrites.length >= WRITE_BATCH_SIZE) flushWrites()
              } catch (readErr) {
                console.warn(`[import] skip ${file}:`, (readErr as Error).message)
              }
              scanned += 1
              this.throttle.emit('library:import:progress', false, {
                folderId, scanned, imported, total, phase: 'scanning',
              })
            })
          } finally {
            flushWrites()
          }
        }
      }

      this.repos.folders.updateTrackCount(folderId, this.repos.tracks.countByFolder(folderId))

      // After the scan is done, fold in any per-track state that lives in the
      // folder's portable `.crate/library.yaml`, then refresh the file
      // so it reflects the new ground truth.
      const backup = getLibraryBackup()
      const restore = backup.readForFolderDetailed(folderPath)
      let mayRefreshBackup = restore.status === 'missing'
      if (restore.status === 'ready') {
        try {
          backup.mergeIntoDb(folderPath, restore.backup)
          mayRefreshBackup = true
        } catch (err) {
          console.error(`[backup] merge failed for ${folderPath}:`, (err as Error).message)
          backup.preserveForRecovery(folderPath, 'merge-failed')
        }
      } else if (restore.status === 'incompatible') {
        backup.preserveForRecovery(folderPath, 'incompatible')
      } else if (restore.status === 'invalid') {
        backup.preserveForRecovery(folderPath, 'invalid')
      }
      if (mayRefreshBackup) backup.writeForFolderImmediate(folderId)

      this.throttle.reset('library:import:progress')
      broadcast('library:import:complete', { folderId, totalImported: imported, total })
      broadcast('library:changed', { reason: 'import' })
    } finally {
      this.scanning.delete(folderId)
    }
  }

  async importFile(folderId: number, filePath: string): Promise<number | null> {
    const expectedFolder = this.repos.folders.getById(folderId)
    if (!expectedFolder) throw new Error(`Folder ${folderId} no longer exists`)
    this.requireImportFileAuthority(expectedFolder, filePath)
    if (this.repos.tracks.getByPath(filePath)) return null

    const md = await readTrackMetadata(filePath)
    // Metadata extraction yields. Re-read folder role/root before constructing
    // catalog rows for a file whose library may now be a backup.
    this.requireImportFileAuthority(expectedFolder, filePath)

    const insertTx = getDatabase().transaction((): number | null => {
      // Re-check inside the insert transaction: between getByPath above and
      // here a concurrent scan could have inserted the same row.
      if (this.repos.tracks.getByPath(filePath)) return null
      this.requireImportFileAuthority(expectedFolder, filePath)
      const parsedArtist = parseArtistName(md.artist)
      const artist = this.repos.artists.getOrCreate(parsedArtist.primary || md.artist)
      const album = this.repos.albums.getOrCreate(md.album, md.albumArtist ?? null, md.year || null)
      if (hasAlbumReleaseEnrichment(md)) {
        this.repos.albums.enrichReleaseMetadata(album.id, md)
      }
      const genre = md.genre ? this.repos.genres.getOrCreate(md.genre) : null
      const row = buildTrackInsert(md, filePath, folderId, album.id, artist.id, genre?.id ?? null)
      const trackId = this.repos.tracks.insert(row)
      return trackId === 0 ? null : trackId
    })

    const trackId = insertTx()
    if (trackId === null) return null

    this.repos.folders.updateTrackCount(folderId, this.repos.tracks.countByFolder(folderId))
    getLibraryBackup().scheduleWriteForFolder(folderId)
    broadcast('library:track:added', { path: filePath })
    broadcast('library:changed', { reason: 'import-file' })
    return trackId
  }

  async waitForFolderIdle(folderId: number): Promise<void> {
    while (this.scanning.has(folderId)) {
      await new Promise<void>(resolve => setTimeout(resolve, 25))
    }
  }

  private requireImportFileAuthority(expectedFolder: DbFolder, filePath: string): void {
    assertLibraryLocationMigrationUnlocked(expectedFolder.id, 'la importación de archivos')
    const current = this.repos.folders.getById(expectedFolder.id)
    requireCurrentLocalLibraryFolder(expectedFolder, current)
    requirePathInsideLocalLibrary(current, filePath)
  }

  async rescanAll(): Promise<void> {
    for (const folder of this.repos.folders.list()) {
      if (folder.provider !== 'local' || folder.role !== 'library') continue
      await this.scan(folder.id, folder.path)
    }
  }
}

let instance: ImportService | null = null
export function getImportService(): ImportService {
  if (!instance) instance = new ImportService()
  return instance
}
