// Portable library metadata. Each imported folder gets a hidden
// `.crate/library.yaml` file that mirrors the user-modifiable
// pieces of state from the SQLite DB (plays, favorites, ratings, EQ
// overrides). When the folder is reconnected on another machine the file is
// read first and its values are merged into the freshly-scanned DB rows.
//
// Sync vs async: scheduled debounced background writes use `fs/promises` so
// reading/writing YAML never stalls the main process event loop, while
// `writeForFolderImmediate()` and `flushAll()` stay synchronous so shutdown
// (`app.on('before-quit')`) drains reliably before closing the DB.

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { Database as BetterSqliteDatabase } from 'better-sqlite3'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { Repos } from '../db/repositories'
import { getDatabase } from '../db/database'
import { getRepos } from '../db/repositories'
import { isLibraryLocationMigrationLocked } from '../library-migration/locationLocks'
import type {
  BackupArtist,
  BackupAlbum,
  BackupFile,
  BackupTrack,
} from '@shared/types/library-backup'
import { BACKUP_DIRNAME, BACKUP_FILENAME, BACKUP_VERSION } from '@shared/types/library-backup'
import {
  mergedPortableTrackState,
  portableTrackState,
  resolvePortableTrackPath,
} from './libraryBackupSafety'

const DEBOUNCE_MS = 2000
const APP_NAME = 'Crate'
const MAX_BACKUP_BYTES = 10 * 1024 * 1024

export type BackupReadResult =
  | { status: 'missing' }
  | { status: 'ready'; backup: BackupFile }
  | { status: 'incompatible'; version: number | null; message: string }
  | { status: 'invalid'; message: string }

function toPosixRelative(folderPath: string, absPath: string): string {
  return relative(folderPath, absPath).split(sep).join('/')
}

function backupPathForFolder(folderPath: string): string {
  return join(folderPath, BACKUP_DIRNAME, BACKUP_FILENAME)
}

function parseBackupContent(raw: string, target: string): BackupReadResult {
  const parsed = parseYaml(raw) as Partial<BackupFile> | null
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', message: 'backup root must be an object' }
  }
  if (parsed.version !== BACKUP_VERSION) {
    console.warn(`[backup] ${target} has unsupported version ${parsed.version}, ignoring`)
    return {
      status: 'incompatible',
      version: typeof parsed.version === 'number' ? parsed.version : null,
      message: `unsupported backup version ${String(parsed.version)}`,
    }
  }
  if (
    (parsed.tracks != null && (typeof parsed.tracks !== 'object' || Array.isArray(parsed.tracks))) ||
    (parsed.artists != null && (typeof parsed.artists !== 'object' || Array.isArray(parsed.artists))) ||
    (parsed.albums != null && (typeof parsed.albums !== 'object' || Array.isArray(parsed.albums)))
  ) {
    return { status: 'invalid', message: 'backup collections must be objects' }
  }
  return { status: 'ready', backup: parsed as BackupFile }
}

function writeYamlAtomic(target: string, payload: BackupFile): void {
  const tmp = `${target}.tmp-${randomUUID()}`
  mkdirSync(dirname(target), { recursive: true })
  try {
    writeFileSync(tmp, stringifyYaml(payload), 'utf8')
    try {
      renameSync(tmp, target)
    } catch (err) {
      // Windows does not reliably replace an existing target with rename.
      // Stage the previous good file and restore it if publishing fails.
      if (!existsSync(target)) throw err
      const previous = `${target}.previous-${randomUUID()}`
      renameSync(target, previous)
      try {
        renameSync(tmp, target)
      } catch (publishErr) {
        if (!existsSync(target)) renameSync(previous, target)
        throw publishErr
      }
      try { unlinkSync(previous) } catch { /* published target is authoritative */ }
    }
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* best-effort temp cleanup */ }
    throw err
  }
}

async function fileExistsAsync(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function writeYamlAtomicAsync(target: string, payload: BackupFile): Promise<void> {
  const tmp = `${target}.tmp-${randomUUID()}`
  await mkdir(dirname(target), { recursive: true })
  try {
    await writeFile(tmp, stringifyYaml(payload), 'utf8')
    try {
      await rename(tmp, target)
    } catch (err) {
      if (!(await fileExistsAsync(target))) throw err
      const previous = `${target}.previous-${randomUUID()}`
      await rename(target, previous)
      try {
        await rename(tmp, target)
      } catch (publishErr) {
        if (!(await fileExistsAsync(target))) await rename(previous, target)
        throw publishErr
      }
      await unlink(previous).catch(() => { /* published target is authoritative */ })
    }
  } catch (err) {
    await unlink(tmp).catch(() => { /* best-effort temp cleanup */ })
    throw err
  }
}

function handleBackupWriteError(folderPath: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM') {
    console.warn(`[backup] folder ${folderPath} is read-only, skipping backup`)
    return
  }
  if (code === 'ENOENT' || code === 'ENOTCONN' || code === 'ENXIO') {
    console.warn(`[backup] folder ${folderPath} appears unmounted, skipping`)
    return
  }
  console.error(`[backup] failed to write backup for ${folderPath}:`, err)
}

class LibraryBackupService {
  private enabled = true
  private timers = new Map<number, NodeJS.Timeout>()
  // Monotonic per-folder generation so sync writes / flushAll / cancel
  // supersede any stale in-flight async background write.
  private writeGen = new Map<number, number>()
  // Serializes async background writes per folder so two atomic renames never
  // race on the same `.crate/library.yaml`.
  private inFlightWrites = new Map<number, Promise<void>>()
  // Tracks folders with an unfinished async write so synchronous flushAll()
  // during app shutdown guarantees the latest DB state lands on disk.
  private dirtyAsyncFolders = new Set<number>()

  private get db(): BetterSqliteDatabase {
    return getDatabase()
  }

  private get repos(): Repos {
    return getRepos()
  }

  private bumpWriteGen(folderId: number): number {
    const next = (this.writeGen.get(folderId) ?? 0) + 1
    this.writeGen.set(folderId, next)
    return next
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    if (!enabled) this.cancelAll()
  }

  isEnabled(): boolean {
    return this.enabled
  }

  // ----- READ -----

  readForFolder(folderPath: string): BackupFile | null {
    const result = this.readForFolderDetailed(folderPath)
    return result.status === 'ready' ? result.backup : null
  }

  readForFolderDetailed(folderPath: string): BackupReadResult {
    const target = backupPathForFolder(folderPath)
    if (!existsSync(target)) return { status: 'missing' }
    try {
      const size = statSync(target).size
      if (size > MAX_BACKUP_BYTES) {
        return { status: 'invalid', message: `backup exceeds ${MAX_BACKUP_BYTES} bytes` }
      }
      const raw = readFileSync(target, 'utf8')
      return parseBackupContent(raw, target)
    } catch (err) {
      console.warn(`[backup] failed to read ${target}: ${(err as Error).message}`)
      return { status: 'invalid', message: (err as Error).message }
    }
  }

  async readForFolderDetailedAsync(folderPath: string): Promise<BackupReadResult> {
    const target = backupPathForFolder(folderPath)
    try {
      const info = await stat(target)
      if (info.size > MAX_BACKUP_BYTES) {
        return { status: 'invalid', message: `backup exceeds ${MAX_BACKUP_BYTES} bytes` }
      }
      const raw = await readFile(target, 'utf8')
      return parseBackupContent(raw, target)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' }
      console.warn(`[backup] failed to read ${target}: ${(err as Error).message}`)
      return { status: 'invalid', message: (err as Error).message }
    }
  }

  preserveForRecovery(folderPath: string, reason: 'merge-failed' | 'incompatible' | 'invalid'): string | null {
    const target = backupPathForFolder(folderPath)
    if (!existsSync(target)) return null
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const recovery = `${target}.recovery-${reason}-${stamp}-${randomUUID()}`
    try {
      renameSync(target, recovery)
      console.warn(`[backup] preserved ${target} as ${recovery}`)
      return recovery
    } catch (err) {
      console.error(`[backup] could not preserve ${target}:`, err)
      return null
    }
  }

  // ----- MERGE -----

  mergeIntoDb(folderPath: string, backup: BackupFile): void {
    const tx = this.db.transaction(() => {
      this.mergeTracks(folderPath, backup.tracks ?? {})
      this.mergeArtists(backup.artists ?? {})
      this.mergeAlbums(backup.albums ?? {})
    })
    tx()
  }

  private mergeTracks(folderPath: string, tracks: Record<string, BackupTrack>): void {
    const update = this.db.prepare(`
      UPDATE tracks
      SET play_count = ?, last_played_date = ?, is_favorite = ?, rating = ?, state_updated_at = ?
      WHERE id = ?
    `)

    for (const [relPath, jt] of Object.entries(tracks)) {
      const absPath = resolvePortableTrackPath(folderPath, relPath)
      if (!absPath || !jt || typeof jt !== 'object' || Array.isArray(jt)) {
        console.warn(`[backup] rejected unsafe or invalid track key ${JSON.stringify(relPath)}`)
        continue
      }
      const dbTrack = this.repos.tracks.getByPath(absPath)
      if (!dbTrack) continue

      const merged = mergedPortableTrackState(dbTrack, jt)
      // Five SET values plus the row id exactly match the six SQL parameters.
      update.run(...merged, dbTrack.id)
    }
  }

  private mergeArtists(artists: Record<string, BackupArtist>): void {
    const findByName = this.db.prepare<
      [string],
      { id: number; is_favorite: number; state_updated_at: number | null }
    >(`SELECT id, is_favorite, state_updated_at FROM artists WHERE name = ?`)
    const update = this.db.prepare(
      `UPDATE artists SET is_favorite = ?, state_updated_at = ? WHERE id = ?`,
    )

    for (const [name, ja] of Object.entries(artists)) {
      const row = findByName.get(name)
      if (!row) continue
      const backupTs = ja.stateUpdatedAt ? Date.parse(ja.stateUpdatedAt) || 0 : 0
      const dbTs = row.state_updated_at ?? 0
      const backupWins = backupTs > dbTs
      if (backupWins && ja.favorite !== undefined) {
        update.run(ja.favorite ? 1 : 0, Math.max(dbTs, backupTs), row.id)
      }
    }
  }

  private mergeAlbums(albums: Record<string, BackupAlbum>): void {
    const findAlbumStmt = this.db.prepare<
      [string, string | null, string | null],
      { id: number; is_favorite: number; state_updated_at: number | null }
    >(
      `SELECT id, is_favorite, state_updated_at
       FROM albums
       WHERE title = ? AND album_artist IS ? AND year IS ?`,
    )

    const update = this.db.prepare(
      `UPDATE albums SET is_favorite = ?, state_updated_at = ? WHERE id = ?`,
    )

    for (const [key, ja] of Object.entries(albums)) {
      let album: { title: string; artist: string | null; year: string | null }
      try {
        const parsed = JSON.parse(key)
        if (!Array.isArray(parsed) || parsed.length < 1) continue
        album = {
          title: String(parsed[0]),
          artist: parsed[1] == null ? null : String(parsed[1]),
          year: parsed[2] == null ? null : String(parsed[2]),
        }
      } catch {
        continue
      }

      const row = findAlbumStmt.get(album.title, album.artist, album.year)
      if (!row) continue

      const backupTs = ja.stateUpdatedAt ? Date.parse(ja.stateUpdatedAt) || 0 : 0
      const dbTs = row.state_updated_at ?? 0
      const backupWins = backupTs > dbTs
      if (backupWins && ja.favorite !== undefined) {
        update.run(ja.favorite ? 1 : 0, Math.max(dbTs, backupTs), row.id)
      }
    }
  }

  // ----- WRITE -----

  writeForFolderImmediate(folderId: number): void {
    if (!this.enabled) return
    const folder = this.repos.folders.getById(folderId)
    if (!folder || folder.provider !== 'local' || folder.role !== 'library') return
    this.cancelForFolder(folderId)
    this.doWrite(folder.id, folder.path)
  }

  scheduleWriteForFolder(folderId: number, delayMs = DEBOUNCE_MS): void {
    if (!this.enabled) return
    const existingTimer = this.timers.get(folderId)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.timers.delete(folderId)
    }
    const timer = setTimeout(() => {
      this.timers.delete(folderId)
      const folder = this.repos.folders.getById(folderId)
      if (folder?.provider === 'local' && folder.role === 'library') {
        this.enqueueAsyncWrite(folder.id, folder.path)
      }
    }, delayMs)
    this.timers.set(folderId, timer)
  }

  scheduleWriteForTrack(trackId: number): void {
    if (!this.enabled) return
    const track = this.repos.tracks.getById(trackId)
    if (track) this.scheduleWriteForFolder(track.folder_id)
  }

  scheduleWriteForArtist(artistId: number): void {
    if (!this.enabled) return
    const rows = this.db
      .prepare<[number], { folder_id: number }>(
        `SELECT DISTINCT folder_id FROM tracks WHERE artist_id = ? AND folder_id IS NOT NULL`,
      )
      .all(artistId)
    for (const { folder_id } of rows) this.scheduleWriteForFolder(folder_id)
  }

  scheduleWriteForAlbum(albumId: number): void {
    if (!this.enabled) return
    const rows = this.db
      .prepare<[number], { folder_id: number }>(
        `SELECT DISTINCT folder_id FROM tracks WHERE album_id = ? AND folder_id IS NOT NULL`,
      )
      .all(albumId)
    for (const { folder_id } of rows) this.scheduleWriteForFolder(folder_id)
  }

  scheduleWriteAll(): void {
    if (!this.enabled) return
    for (const folder of this.repos.folders.list()) {
      if (folder.provider !== 'local' || folder.role !== 'library') continue
      this.scheduleWriteForFolder(folder.id)
    }
  }

  flushAll(): void {
    // Drain any pending debounced or unfinished async writes synchronously.
    // Runs even if the feature was disabled mid-session so that the on-disk
    // YAML reflects the last good state before quit.
    const folderIds = new Set<number>([
      ...this.timers.keys(),
      ...this.dirtyAsyncFolders,
    ])
    for (const folderId of folderIds) {
      const folder = this.repos.folders.getById(folderId)
      this.cancelForFolder(folderId)
      if (folder?.provider === 'local' && folder.role === 'library') {
        this.doWrite(folder.id, folder.path)
      }
    }
  }

  cancelForFolder(folderId: number): void {
    this.bumpWriteGen(folderId)
    this.dirtyAsyncFolders.delete(folderId)
    const t = this.timers.get(folderId)
    if (t) {
      clearTimeout(t)
      this.timers.delete(folderId)
    }
  }

  cancelAll(): void {
    for (const folderId of new Set([...this.timers.keys(), ...this.dirtyAsyncFolders])) {
      this.bumpWriteGen(folderId)
    }
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    this.dirtyAsyncFolders.clear()
  }

  // ----- INTERNAL -----

  private enqueueAsyncWrite(folderId: number, folderPath: string): void {
    const gen = this.bumpWriteGen(folderId)
    this.dirtyAsyncFolders.add(folderId)
    const prev = this.inFlightWrites.get(folderId) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(() => this.doWriteAsync(folderId, folderPath, gen))
      .finally(() => {
        if (this.inFlightWrites.get(folderId) === next) {
          this.inFlightWrites.delete(folderId)
        }
        if (this.writeGen.get(folderId) === gen) {
          this.dirtyAsyncFolders.delete(folderId)
        }
      })
    this.inFlightWrites.set(folderId, next)
  }

  private async doWriteAsync(folderId: number, folderPath: string, gen: number): Promise<void> {
    if (this.writeGen.get(folderId) !== gen) return
    if (isLibraryLocationMigrationLocked(folderId, this.db)) return
    try {
      // Never overwrite bytes we could not safely understand. ImportService
      // will preserve such a file under a recovery suffix first.
      const current = await this.readForFolderDetailedAsync(folderPath)
      if (this.writeGen.get(folderId) !== gen) return
      if (isLibraryLocationMigrationLocked(folderId, this.db)) return
      const folder = this.repos.folders.getById(folderId)
      if (!folder || folder.provider !== 'local' || folder.role !== 'library' || folder.path !== folderPath) {
        return
      }
      if (current.status === 'invalid' || current.status === 'incompatible') {
        console.warn(`[backup] refusing to overwrite ${backupPathForFolder(folderPath)}: ${current.message}`)
        return
      }
      const existingCreatedAt = current.status === 'ready' ? current.backup.createdAt : undefined
      const payload = this.buildBackupFor(folderId, folderPath, existingCreatedAt)
      if (this.writeGen.get(folderId) !== gen) return
      const target = backupPathForFolder(folderPath)
      await writeYamlAtomicAsync(target, payload)
    } catch (err) {
      handleBackupWriteError(folderPath, err)
    }
  }

  private doWrite(folderId: number, folderPath: string): void {
    if (isLibraryLocationMigrationLocked(folderId, this.db)) return
    try {
      // Never overwrite bytes we could not safely understand. ImportService
      // will preserve such a file under a recovery suffix first.
      const current = this.readForFolderDetailed(folderPath)
      if (current.status === 'invalid' || current.status === 'incompatible') {
        console.warn(`[backup] refusing to overwrite ${backupPathForFolder(folderPath)}: ${current.message}`)
        return
      }
      const existingCreatedAt = current.status === 'ready' ? current.backup.createdAt : undefined
      const payload = this.buildBackupFor(folderId, folderPath, existingCreatedAt)
      const target = backupPathForFolder(folderPath)
      writeYamlAtomic(target, payload)
    } catch (err) {
      handleBackupWriteError(folderPath, err)
    }
  }

  private buildBackupFor(
    folderId: number,
    folderPath: string,
    existingCreatedAt?: string,
  ): BackupFile {
    // Preserve createdAt from the already-parsed existing backup (zero extra
    // disk read or YAML parse).
    const createdAt = existingCreatedAt || new Date().toISOString()

    const trackRows = this.db
      .prepare<
        [number],
        {
          id: number
          path: string
          play_count: number
          last_played_date: string | null
          is_favorite: number
          rating: number | null
          state_updated_at: number | null
        }
      >(
        `SELECT id, path, play_count, last_played_date, is_favorite, rating,
                state_updated_at
         FROM tracks WHERE folder_id = ?`,
      )
      .all(folderId)

    const tracks: Record<string, BackupTrack> = {}
    for (const row of trackRows) {
      const entry = portableTrackState(row)
      if (!entry) continue
      const rel = toPosixRelative(folderPath, row.path)
      tracks[rel] = entry
    }

    const artistRows = this.db
      .prepare<
        [number],
        { name: string; is_favorite: number; state_updated_at: number | null }
      >(
        `SELECT DISTINCT a.name, a.is_favorite, a.state_updated_at
         FROM artists a JOIN tracks t ON t.artist_id = a.id
         WHERE t.folder_id = ?`,
      )
      .all(folderId)

    const artists: Record<string, BackupArtist> = {}
    for (const ar of artistRows) {
      if (!ar.is_favorite && !ar.state_updated_at) continue
      const entry: BackupArtist = {}
      if (ar.state_updated_at) entry.favorite = Boolean(ar.is_favorite)
      else if (ar.is_favorite) entry.favorite = true
      if (ar.state_updated_at) entry.stateUpdatedAt = new Date(ar.state_updated_at).toISOString()
      artists[ar.name] = entry
    }

    const albumRows = this.db
      .prepare<
        [number],
        {
          title: string
          album_artist: string | null
          year: string | null
          is_favorite: number
          state_updated_at: number | null
        }
      >(
        `SELECT DISTINCT a.title, a.album_artist, a.year, a.is_favorite, a.state_updated_at
         FROM albums a
         JOIN tracks t ON t.album_id = a.id
         WHERE t.folder_id = ?`,
      )
      .all(folderId)

    const albums: Record<string, BackupAlbum> = {}
    for (const a of albumRows) {
      if (!a.is_favorite && !a.state_updated_at) continue
      const key = JSON.stringify([a.title, a.album_artist, a.year])
      const entry: BackupAlbum = {}
      if (a.state_updated_at) entry.favorite = Boolean(a.is_favorite)
      else if (a.is_favorite) entry.favorite = true
      if (a.state_updated_at) entry.stateUpdatedAt = new Date(a.state_updated_at).toISOString()
      albums[key] = entry
    }

    return {
      version: BACKUP_VERSION,
      appName: APP_NAME,
      createdAt,
      updatedAt: new Date().toISOString(),
      tracks,
      artists,
      albums,
    }
  }
}

let instance: LibraryBackupService | null = null
export function getLibraryBackup(): LibraryBackupService {
  if (!instance) instance = new LibraryBackupService()
  return instance
}
