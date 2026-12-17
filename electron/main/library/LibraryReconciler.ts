import { unlinkSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import type { DbFolder, DbTrack } from '@shared/types/db'
import type { LibraryScanReason, LibraryScanRun } from '@shared/types/ipc-contract'
import { getDatabase } from '../db/database'
import { getRepos, type Repos } from '../db/repositories'
import { normalizeName } from '../db/repositories/normalize'
import { broadcast } from '../ipc/events'
import { getLyricsBackfillService } from '../lyrics/LyricsBackfillService'
import { getLyricsIndexService } from '../lyrics/LyricsIndexService'
import { getLyricsSettings } from '../lyrics/LyricsSettings'
import { getLibraryBackup } from '../services/LibraryBackup'
import { getLibraryWorkerClient } from '../workers/LibraryWorkerClient'
import type { MetadataParseTask } from '../workers/protocol'
import { parseArtistName } from './ArtistNameParser'
import {
  AUDIO_EXTENSIONS,
  buildTrackInsert,
  collectAudioFiles,
  collectLrcFiles,
  isAudioPath,
} from './ImportService'
import { getLibraryScanSettings } from './LibraryScanSettings'
import {
  readTrackMetadata,
  serializeTrackExtendedMetadata,
  type PrecomputedFileStat,
  type TrackMetadata,
} from './MetadataExtractor'
import { isOrphanLrc } from './orphanLrc'
import {
  collectLibraryFilesWithStats,
  LibraryCollectionError,
  statFilesBounded,
  type CollectedFileEntry,
} from './libraryFileCollector'
import { requireCurrentLocalLibraryFolder, requirePathInsideLocalLibrary } from './libraryRootGuards'
import { requireLocalLibraryTrackPath } from './localLibraryTrackGuard'
import { assertLibraryLocationMigrationUnlocked, isLibraryLocationMigrationLocked } from '../library-migration/locationLocks'

const BACKGROUND_SCAN_INTERVAL_MS = 5 * 60 * 1000
const WATCH_DEBOUNCE_MS = 1000
const WRITE_BATCH_SIZE = 150
const MAX_INCREMENTAL_PATHS = 100
const EMPTY_STEMS: ReadonlySet<string> = new Set<string>()
const AUDIO_EXTENSION_LIST = [...AUDIO_EXTENSIONS]

interface ScanCounts {
  added: number
  updated: number
  removed: number
  skipped: number
}

interface PendingMetadataWrite {
  path: string
  md: TrackMetadata | null
  error?: string
}

interface BatchWriteContext {
  folder: DbFolder
  artistIds: Map<string, number>
  albumIds: Map<string, number>
  enrichedAlbums: Set<string>
  genreIds: Map<string, number>
  addedTrackIds: number[]
}

export interface WatchPathChange {
  kind: 'file' | 'dir'
  path: string
}

interface PendingWatchChanges {
  fullScan: boolean
  reason: LibraryScanReason
  filePaths: Set<string>
  dirPaths: Set<string>
}

function emptyCounts(): ScanCounts {
  return { added: 0, updated: 0, removed: 0, skipped: 0 }
}

function trackNeedsRefreshFromStat(track: DbTrack, entry: CollectedFileEntry | undefined): boolean {
  if (!entry || entry.size == null || entry.mtimeMs == null) return false
  if (track.file_size != null && track.file_size !== entry.size) return true
  if (!track.date_modified) return true
  const dbModified = Date.parse(track.date_modified)
  if (!Number.isFinite(dbModified)) return true
  return Math.abs(dbModified - entry.mtimeMs) > 1000
}

function precomputedStatFromEntry(entry: CollectedFileEntry | undefined): PrecomputedFileStat | undefined {
  if (!entry || entry.size == null || entry.mtimeMs == null) return undefined
  return { size: entry.size, mtimeMs: entry.mtimeMs }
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

function normalizeRenameKey(path: string): string {
  return path.normalize('NFC').toLocaleLowerCase('en-US')
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === code
}

async function pathIsAccessibleDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath)
    return info.isDirectory()
  } catch {
    return false
  }
}

class LibraryReconciler {
  private repos: Repos
  private running = new Map<number, Promise<LibraryScanRun>>()
  private timers = new Map<number, NodeJS.Timeout>()
  private pendingChanges = new Map<number, PendingWatchChanges>()
  private backgroundTimer: NodeJS.Timeout | null = null

  constructor() {
    this.repos = getRepos()
  }

  startBackgroundSweep(): void {
    if (this.backgroundTimer) return
    this.backgroundTimer = setInterval(() => {
      void this.scanAll('background').catch(err => {
        console.warn('[library-scan] background sweep failed:', (err as Error).message)
      })
    }, BACKGROUND_SCAN_INTERVAL_MS)
  }

  dispose(): void {
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer)
      this.backgroundTimer = null
    }
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.pendingChanges.clear()
  }

  setRetentionDays(days: number | null): void {
    const next = getLibraryScanSettings().setRetentionDays(days)
    this.repos.libraryScanLog.purgeOlderThan(next)
  }

  scheduleFolderScan(folderId: number, reason: LibraryScanReason = 'watch', delayMs = WATCH_DEBOUNCE_MS): void {
    this.pendingChanges.set(folderId, {
      fullScan: true,
      reason,
      filePaths: new Set(),
      dirPaths: new Set(),
    })
    this.armTimer(folderId, delayMs)
  }

  schedulePathChanges(
    folderId: number,
    change: WatchPathChange,
    reason: LibraryScanReason = 'watch',
    delayMs = WATCH_DEBOUNCE_MS,
  ): void {
    let entry = this.pendingChanges.get(folderId)
    if (!entry) {
      entry = { fullScan: false, reason, filePaths: new Set(), dirPaths: new Set() }
      this.pendingChanges.set(folderId, entry)
    }
    if (!entry.fullScan) {
      if (change.kind === 'dir') entry.dirPaths.add(change.path)
      else entry.filePaths.add(change.path)
      if (entry.filePaths.size + entry.dirPaths.size > MAX_INCREMENTAL_PATHS) {
        entry.fullScan = true
        entry.filePaths.clear()
        entry.dirPaths.clear()
      }
    }
    this.armTimer(folderId, delayMs)
  }

  private armTimer(folderId: number, delayMs: number): void {
    const existing = this.timers.get(folderId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(folderId)
      const pending = this.pendingChanges.get(folderId)
      this.pendingChanges.delete(folderId)
      const reason = pending?.reason ?? 'watch'

      // If a scan is already in flight for this folder, hold onto pending
      // changes and reschedule right after it completes so nothing is dropped.
      if (this.running.has(folderId)) {
        if (pending) this.mergePendingChanges(folderId, pending)
        const active = this.running.get(folderId)
        void active?.finally(() => {
          if (this.pendingChanges.has(folderId) && !this.timers.has(folderId)) {
            this.armTimer(folderId, 250)
          }
        })
        return
      }

      const task =
        pending && !pending.fullScan && reason === 'watch' && (pending.filePaths.size > 0 || pending.dirPaths.size > 0)
          ? this.reconcileIncremental(folderId, pending, reason)
          : this.scanFolder(folderId, reason)

      void task.catch(err => {
        console.warn(`[library-scan] folder ${folderId} scan failed:`, (err as Error).message)
      })
    }, delayMs)
    this.timers.set(folderId, timer)
  }

  private mergePendingChanges(folderId: number, incoming: PendingWatchChanges): void {
    const existing = this.pendingChanges.get(folderId)
    if (!existing) {
      this.pendingChanges.set(folderId, incoming)
      return
    }
    if (existing.fullScan || incoming.fullScan) {
      existing.fullScan = true
      existing.filePaths.clear()
      existing.dirPaths.clear()
      return
    }
    for (const p of incoming.filePaths) existing.filePaths.add(p)
    for (const p of incoming.dirPaths) existing.dirPaths.add(p)
    if (existing.filePaths.size + existing.dirPaths.size > MAX_INCREMENTAL_PATHS) {
      existing.fullScan = true
      existing.filePaths.clear()
      existing.dirPaths.clear()
    }
  }

  async scanAll(reason: LibraryScanReason): Promise<LibraryScanRun[]> {
    const runs: LibraryScanRun[] = []
    for (const folder of this.repos.folders.list()) {
      if (folder.provider !== 'local' || folder.role !== 'library') continue
      if (isLibraryLocationMigrationLocked(folder.id)) continue
      runs.push(await this.scanFolder(folder.id, reason))
    }
    this.purgeOldLogs()
    return runs
  }

  async scanFolder(folderId: number, reason: LibraryScanReason): Promise<LibraryScanRun> {
    assertLibraryLocationMigrationUnlocked(folderId, 'el indexado local')
    const current = this.running.get(folderId)
    if (current) return current

    const task = this.scanFolderNow(folderId, reason)
      .finally(() => {
        this.running.delete(folderId)
      })
    this.running.set(folderId, task)
    return task
  }

  async waitForFolderIdle(folderId: number): Promise<void> {
    const running = this.running.get(folderId)
    if (running) await Promise.allSettled([running])
  }

  async scanLog(folderId: number | null, limit: number) {
    return {
      folders: this.repos.folders.list(),
      runs: this.repos.libraryScanLog.listRuns(folderId, limit),
      events: this.repos.libraryScanLog.listEvents(folderId, limit),
    }
  }

  private async reconcileIncremental(
    folderId: number,
    changes: PendingWatchChanges,
    reason: LibraryScanReason,
  ): Promise<LibraryScanRun> {
    assertLibraryLocationMigrationUnlocked(folderId, 'el indexado local')
    const current = this.running.get(folderId)
    if (current) return current

    const task = this.runScanTransaction(folderId, reason, async (folder, runId, counts) => {
      await this.reconcileChangedPaths(folder, runId, counts, changes, reason)
    }).finally(() => {
      this.running.delete(folderId)
    })
    this.running.set(folderId, task)
    return task
  }

  private async scanFolderNow(folderId: number, reason: LibraryScanReason): Promise<LibraryScanRun> {
    return this.runScanTransaction(folderId, reason, async (folder, runId, counts) => {
      await this.reconcileExistingRoot(folder, runId, counts, reason)
    })
  }

  private async runScanTransaction(
    folderId: number,
    reason: LibraryScanReason,
    work: (folder: DbFolder, runId: number, counts: ScanCounts) => Promise<void>,
  ): Promise<LibraryScanRun> {
    const folder = this.repos.folders.getById(folderId)
    if (!folder) throw new Error(`Folder ${folderId} no longer exists`)
    if (folder.provider !== 'local' || folder.role !== 'library') {
      throw new Error(`Folder ${folderId} is not a local library`)
    }

    const run = this.repos.libraryScanLog.startRun({ folderId: folder.id, reason })
    const counts = emptyCounts()

    try {
      if (!(await pathIsAccessibleDirectory(folder.path))) {
        this.recordUnavailableRoot(folder, run.id)
      } else {
        await work(folder, run.id, counts)
      }

      const finished = this.repos.libraryScanLog.finishRun({
        id: run.id,
        status: 'completed',
        ...counts,
      })
      this.purgeOldLogs()
      if (counts.added > 0 || counts.updated > 0 || counts.removed > 0) {
        broadcast('library:changed', { reason: 'library-scan' })
      }
      return finished
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof LibraryCollectionError) {
        this.repos.libraryScanLog.addEvent({
          runId: run.id,
          folderId: folder.id,
          type: 'root_unavailable',
          path: err.path,
          title: folder.name,
          detail: 'Scan was incomplete; the existing catalog was preserved',
        })
      }
      this.repos.libraryScanLog.addEvent({
        runId: run.id,
        folderId: folder.id,
        type: 'error',
        path: folder.path,
        title: folder.name,
        detail: message,
      })
      const failed = this.repos.libraryScanLog.finishRun({
        id: run.id,
        status: 'failed',
        ...counts,
        error: message,
      })
      this.purgeOldLogs()
      throw Object.assign(new Error(message), { run: failed })
    }
  }

  private recordUnavailableRoot(folder: DbFolder, runId: number): void {
    const tracks = this.repos.tracks.getByFolder(folder.id)
    this.repos.libraryScanLog.addEvent({
      runId,
      folderId: folder.id,
      type: 'root_unavailable',
      path: folder.path,
      title: folder.name,
      detail: `${tracks.length} tracks preserved until the library root is available again`,
    })
  }

  private broadcastDiscovering(folderId: number, reason: LibraryScanReason): void {
    broadcast('library:import:progress', {
      folderId,
      scanned: 0,
      imported: 0,
      total: 0,
      phase: 'discovering',
      scanReason: reason,
    })
  }

  private broadcastScanning(
    folderId: number,
    scanned: number,
    imported: number,
    total: number,
    reason: LibraryScanReason,
  ): void {
    broadcast('library:import:progress', {
      folderId,
      scanned,
      imported,
      total,
      phase: 'scanning',
      scanReason: reason,
    })
  }

  private broadcastComplete(
    folderId: number,
    totalImported: number,
    total: number,
    reason: LibraryScanReason,
  ): void {
    broadcast('library:import:complete', {
      folderId,
      totalImported,
      total,
      scanReason: reason,
    })
  }

  private async collectAudioViaWorker(folder: DbFolder): Promise<CollectedFileEntry[] | null> {
    try {
      return await getLibraryWorkerClient().collectAudioWithStats(folder.path, AUDIO_EXTENSION_LIST)
    } catch (err) {
      if (err instanceof LibraryCollectionError) throw err
      console.warn(
        `[library-scan] worker directory walk failed for folder ${folder.id}, using async in-main walk: ${err instanceof Error ? err.message : String(err)}`,
      )
      return null
    }
  }

  private async collectAudioFallback(folder: DbFolder): Promise<CollectedFileEntry[]> {
    const files = await collectAudioFiles(folder.path)
    return statFilesBounded(files)
  }

  private async reconcileExistingRoot(
    folder: DbFolder,
    runId: number,
    counts: ScanCounts,
    reason: LibraryScanReason,
  ): Promise<void> {
    this.broadcastDiscovering(folder.id, reason)
    const collected = (await this.collectAudioViaWorker(folder)) ?? (await this.collectAudioFallback(folder))
    const files = collected.map(entry => entry.path)
    const statsByPath = new Map<string, CollectedFileEntry>(collected.map(entry => [entry.path, entry]))

    // Discovery yields to the event loop. Re-read the DB before the scan starts
    // its catalog-mutating phase so a newly assigned backup is never treated as
    // an empty/changed source library.
    this.requireCurrentFolder(folder)
    const filesOnDisk = new Set(files)
    const tracks = this.repos.tracks.getByFolder(folder.id)
    const tracksByPath = new Map(tracks.map(track => [track.path, track]))
    const total = files.length

    const renamedIds = this.applyCaseAndUnicodeRenames(
      folder,
      runId,
      counts,
      tracks,
      files,
      filesOnDisk,
      tracksByPath,
      statsByPath,
    )

    const removed = tracks.filter(track => !filesOnDisk.has(track.path) && !renamedIds.has(track.id))
    this.removeDeletedTracks(folder, runId, counts, removed)

    // Phase 1: classify files into the ones that actually need a metadata read
    // (new imports + changed files). Unchanged files do no work.
    const toImport: string[] = []
    const refreshByPath = new Map<string, DbTrack>()
    for (const file of files) {
      const existing = tracksByPath.get(file)
      if (!existing) {
        if (isAudioPath(file)) toImport.push(file)
      } else if (trackNeedsRefreshFromStat(existing, statsByPath.get(file))) {
        refreshByPath.set(file, existing)
      }
    }

    const existingPaths = new Set(tracksByPath.keys())
    await this.ingestMetadataWork({
      folder,
      runId,
      counts,
      reason,
      total,
      toImport,
      refreshByPath,
      statsByPath,
      existingPaths,
    })

    // Best-effort: never let lyrics cleanup abort a scan.
    try {
      this.requireCurrentFolder(folder)
      await this.cleanupOrphanLrc(folder, runId, files)
    } catch (err) {
      console.warn(`[lyrics-cleanup] folder ${folder.id} failed:`, (err as Error).message)
    }

    this.repos.folders.updateTrackCount(folder.id, this.repos.tracks.countByFolder(folder.id))
    if (counts.added > 0 || counts.updated > 0 || counts.removed > 0) {
      getLibraryBackup().scheduleWriteForFolder(folder.id)
    }
    this.broadcastComplete(folder.id, counts.added, total, reason)
  }

  // Incremental reconciliation for FolderWatcher file/directory events. Only
  // touches the affected paths / subtrees instead of walking and statting the
  // entire library root.
  private async reconcileChangedPaths(
    folder: DbFolder,
    runId: number,
    counts: ScanCounts,
    changes: PendingWatchChanges,
    reason: LibraryScanReason,
  ): Promise<void> {
    const resolvedRoot = resolve(folder.path)
    const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`
    const isInsideRoot = (candidate: string): boolean => {
      const resolvedCandidate = resolve(candidate)
      return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(rootPrefix)
    }

    const validFilePaths = [...changes.filePaths].filter(isInsideRoot)
    const validDirPaths = [...changes.dirPaths].filter(isInsideRoot)
    if (validFilePaths.length === 0 && validDirPaths.length === 0) return

    const statsByPath = new Map<string, CollectedFileEntry>()
    const presentFiles = new Set<string>()
    const missingFilePaths = new Set<string>()
    const scannedDirPrefixes: string[] = []
    const affectedParentDirs = new Set<string>()

    // 1. Inspect changed directories (only those subtrees, never the whole root).
    for (const dirPath of validDirPaths) {
      const resolvedDir = resolve(dirPath)
      const dirPrefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`
      try {
        const info = await stat(dirPath)
        if (info.isDirectory()) {
          const entries = await collectLibraryFilesWithStats(dirPath, name => isAudioPath(name))
          for (const entry of entries) {
            presentFiles.add(entry.path)
            statsByPath.set(entry.path, entry)
          }
          scannedDirPrefixes.push(dirPrefix)
        }
      } catch (err) {
        if (isErrnoCode(err, 'ENOENT')) {
          scannedDirPrefixes.push(dirPrefix)
        } else {
          throw new LibraryCollectionError(dirPath, err)
        }
      }
    }

    // 2. Inspect individual changed files using case-accurate parent readdir +
    // bounded async stat (handles case-only renames cleanly on APFS/NTFS).
    const filesByParent = new Map<string, string[]>()
    for (const filePath of validFilePaths) {
      if (presentFiles.has(filePath)) continue
      const parent = dirname(filePath)
      let bucket = filesByParent.get(parent)
      if (!bucket) {
        bucket = []
        filesByParent.set(parent, bucket)
      }
      bucket.push(filePath)
    }

    const existingToStat: string[] = []
    for (const [parentDir, candidates] of filesByParent) {
      let actualNames: Set<string> | null = null
      try {
        const entries = await readdir(parentDir, { withFileTypes: true })
        actualNames = new Set<string>()
        for (const ent of entries) {
          if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
          if (ent.isFile()) actualNames.add(ent.name)
        }
      } catch (err) {
        if (isErrnoCode(err, 'ENOENT')) {
          actualNames = new Set()
        } else {
          throw new LibraryCollectionError(parentDir, err)
        }
      }
      for (const filePath of candidates) {
        if (actualNames.has(basename(filePath))) {
          if (isAudioPath(filePath)) existingToStat.push(filePath)
        } else {
          missingFilePaths.add(filePath)
        }
      }
    }

    if (existingToStat.length > 0) {
      const statted = await statFilesBounded(existingToStat)
      for (const entry of statted) {
        presentFiles.add(entry.path)
        statsByPath.set(entry.path, entry)
      }
    }

    // Discovery yielded to the event loop — revalidate authority before mutating DB.
    this.requireCurrentFolder(folder)

    // 3. Gather only the relevant DB tracks (indexed getByPath for file-only
    // changes; folder subset filter only when a directory was added/removed).
    const relevantTracksByPath = new Map<string, DbTrack>()
    if (scannedDirPrefixes.length > 0) {
      for (const track of this.repos.tracks.getByFolder(folder.id)) {
        const resolvedTrack = resolve(track.path)
        if (
          presentFiles.has(track.path) ||
          missingFilePaths.has(track.path) ||
          scannedDirPrefixes.some(prefix => resolvedTrack.startsWith(prefix))
        ) {
          relevantTracksByPath.set(track.path, track)
        }
      }
    } else {
      for (const filePath of [...presentFiles, ...missingFilePaths]) {
        const track = this.repos.tracks.getByPath(filePath)
        if (track && track.folder_id === folder.id) {
          relevantTracksByPath.set(track.path, track)
        }
      }
    }

    const relevantTracks = [...relevantTracksByPath.values()]
    const presentList = [...presentFiles]

    const renamedIds = this.applyCaseAndUnicodeRenames(
      folder,
      runId,
      counts,
      relevantTracks,
      presentList,
      presentFiles,
      relevantTracksByPath,
      statsByPath,
    )

    const removed = relevantTracks.filter(track => !presentFiles.has(track.path) && !renamedIds.has(track.id))
    for (const track of removed) affectedParentDirs.add(dirname(track.path))
    this.removeDeletedTracks(folder, runId, counts, removed)

    const toImport: string[] = []
    const refreshByPath = new Map<string, DbTrack>()
    for (const file of presentList) {
      const existing = relevantTracksByPath.get(file)
      if (!existing) {
        if (isAudioPath(file)) toImport.push(file)
      } else if (trackNeedsRefreshFromStat(existing, statsByPath.get(file))) {
        refreshByPath.set(file, existing)
      }
    }

    const total = presentList.length
    const existingPaths = new Set(relevantTracksByPath.keys())
    if (toImport.length > 0 || refreshByPath.size > 0) {
      await this.ingestMetadataWork({
        folder,
        runId,
        counts,
        reason,
        total,
        toImport,
        refreshByPath,
        statsByPath,
        existingPaths,
      })
    }

    if (counts.removed > 0 && getLyricsSettings().get().deleteOrphanLyrics && affectedParentDirs.size > 0) {
      try {
        this.requireCurrentFolder(folder)
        await this.cleanupOrphanLrcInDirs(folder, runId, affectedParentDirs)
      } catch (err) {
        console.warn(`[lyrics-cleanup] incremental cleanup for folder ${folder.id} failed:`, (err as Error).message)
      }
    }

    if (counts.added > 0 || counts.updated > 0 || counts.removed > 0) {
      this.repos.folders.updateTrackCount(folder.id, this.repos.tracks.countByFolder(folder.id))
      getLibraryBackup().scheduleWriteForFolder(folder.id)
      this.broadcastComplete(folder.id, counts.added, total, reason)
    }
  }

  private applyCaseAndUnicodeRenames(
    folder: DbFolder,
    runId: number,
    counts: ScanCounts,
    tracks: DbTrack[],
    files: string[],
    filesOnDisk: Set<string>,
    tracksByPath: Map<string, DbTrack>,
    statsByPath: Map<string, CollectedFileEntry>,
  ): Set<number> {
    // Preserve track identity for case-only / Unicode-normalization renames.
    // We only accept an unambiguous normalized path and matching size; broader
    // content-based rename detection belongs in a fingerprinted scan.
    const untrackedByNormalized = new Map<string, string[]>()
    for (const file of files) {
      if (tracksByPath.has(file)) continue
      const key = normalizeRenameKey(file)
      const bucket = untrackedByNormalized.get(key) ?? []
      bucket.push(file)
      untrackedByNormalized.set(key, bucket)
    }

    const renames: Array<{ track: DbTrack; candidate: string }> = []
    const renamedIds = new Set<number>()
    for (const track of tracks) {
      if (filesOnDisk.has(track.path)) continue
      const candidates = untrackedByNormalized.get(normalizeRenameKey(track.path)) ?? []
      if (candidates.length !== 1) continue
      const candidate = candidates[0]
      const candidateStat = statsByPath.get(candidate)
      if (!candidateStat || candidateStat.size == null) continue
      if (track.file_size != null && track.file_size !== candidateStat.size) continue
      renames.push({ track, candidate })
      renamedIds.add(track.id)
    }

    if (renames.length === 0) return renamedIds

    const lyricsIndex = getLyricsIndexService()
    const applyRenames = getDatabase().transaction(() => {
      for (const { track, candidate } of renames) {
        this.repos.tracks.updatePath(track.id, candidate, basename(candidate))
        this.repos.libraryScanLog.addEvent({
          runId,
          folderId: folder.id,
          type: 'updated',
          path: candidate,
          title: track.title,
          detail: `Path rename detected from ${track.path}`,
        })
      }
    })
    applyRenames()

    for (const { track, candidate } of renames) {
      const indexedLyrics = lyricsIndex.lookup(folder.id, folder.path, track.path)
      if (indexedLyrics) {
        lyricsIndex.remove(folder.id, folder.path, track.path)
        lyricsIndex.set(folder.id, folder.path, candidate, indexedLyrics)
      }
      tracksByPath.delete(track.path)
      tracksByPath.set(candidate, { ...track, path: candidate, filename: basename(candidate) })
      counts.updated += 1
    }

    return renamedIds
  }

  private removeDeletedTracks(
    folder: DbFolder,
    runId: number,
    counts: ScanCounts,
    removed: DbTrack[],
  ): void {
    if (removed.length === 0) return
    counts.removed += removed.length
    this.repos.libraryScanLog.addEvents(removed.map(track => ({
      runId,
      folderId: folder.id,
      type: 'removed',
      path: track.path,
      title: track.title,
      detail: 'File no longer exists',
    })))
    this.repos.tracks.deleteByIds(removed.map(track => track.id))
    // Prune the per-folder lyrics index so entries for deleted tracks don't
    // linger (otherwise they're only cleared on a forced rebuild).
    const lyricsIndex = getLyricsIndexService()
    for (const track of removed) lyricsIndex.removeEntryForTrack(track)
  }

  private async ingestMetadataWork(args: {
    folder: DbFolder
    runId: number
    counts: ScanCounts
    reason: LibraryScanReason
    total: number
    toImport: string[]
    refreshByPath: Map<string, DbTrack>
    statsByPath: Map<string, CollectedFileEntry>
    existingPaths: Set<string>
  }): Promise<void> {
    const { folder, runId, counts, reason, total, toImport, refreshByPath, statsByPath, existingPaths } = args
    const importSet = new Set(toImport)
    const work = [...toImport, ...refreshByPath.keys()]
    const workTasks: MetadataParseTask[] = work.map(path => ({
      path,
      fileStat: precomputedStatFromEntry(statsByPath.get(path)),
    }))

    // Unchanged files count as already scanned so progress still reaches total.
    let scanned = total - work.length
    const emitProgress = (): void => {
      this.broadcastScanning(folder.id, scanned, counts.added, total, reason)
    }
    emitProgress()

    if (work.length === 0) return

    const db = getDatabase()
    let pendingBatch: PendingMetadataWrite[] = []
    let authorityError: Error | null = null

    const flushBatch = (): void => {
      if (pendingBatch.length === 0) return
      const batch = pendingBatch
      pendingBatch = []

      // Validate folder authority once per transaction batch before any write.
      const currentFolder = this.requireCurrentFolder(folder)
      const ctx: BatchWriteContext = {
        folder: currentFolder,
        artistIds: new Map(),
        albumIds: new Map(),
        enrichedAlbums: new Set(),
        genreIds: new Map(),
        addedTrackIds: [],
      }

      const writeTx = db.transaction((items: PendingMetadataWrite[]) => {
        for (const item of items) {
          try {
            if (item.error || !item.md) {
              const existing = refreshByPath.get(item.path)
              if (existing) this.recordRefreshSkip(existing, runId, counts, item.error ?? 'metadata read failed')
              else if (importSet.has(item.path)) this.recordImportSkip(folder.id, item.path, runId, counts, item.error ?? 'metadata read failed')
            } else if (importSet.has(item.path)) {
              this.applyImportedMetadata(folder.id, item.path, item.md, runId, counts, ctx, existingPaths)
            } else {
              const existing = refreshByPath.get(item.path)
              if (existing) this.applyRefreshedMetadata(existing, item.md, runId, counts, ctx)
            }
          } catch (err) {
            // A DB write failure for one item must never abort the whole batch.
            const existing = refreshByPath.get(item.path)
            if (existing) this.recordRefreshSkip(existing, runId, counts, err)
            else this.recordImportSkip(folder.id, item.path, runId, counts, err)
          }
        }
      })

      writeTx(batch)

      // Kick off background lyrics fetch only after the batch transaction commits.
      if (ctx.addedTrackIds.length > 0) {
        try {
          const backfill = getLyricsBackfillService()
          for (const trackId of ctx.addedTrackIds) backfill.enqueue(trackId)
        } catch {
          /* best-effort */
        }
      }
    }

    // Phase 2: parse metadata in the library worker (off the main thread) and
    // apply buffered results in SQLite transactions here in main.
    const applyItem = (path: string, md: TrackMetadata | null, error?: string): void => {
      if (authorityError) return
      try {
        // Worker results can arrive after the destination was reclassified.
        this.requireCurrentFolder(folder)
        pendingBatch.push({ path, md, error })
        if (pendingBatch.length >= WRITE_BATCH_SIZE) {
          flushBatch()
        }
      } catch (err) {
        pendingBatch = []
        authorityError = err instanceof Error ? err : new Error(String(err))
        return
      }
      scanned += 1
      if (scanned === total || scanned % 50 === 0) emitProgress()
    }

    try {
      await getLibraryWorkerClient().parseMetadata(workTasks, applyItem)
      if (authorityError) throw authorityError
      flushBatch()
    } catch (err) {
      if (authorityError) throw authorityError
      // Commit any valid items streamed before the worker failed.
      try {
        flushBatch()
      } catch (flushErr) {
        pendingBatch = []
        throw flushErr
      }

      // Worker unavailable / crashed: fall back to in-main parsing so the scan
      // still completes (still using batched SQLite transactions).
      console.warn(
        `[library-scan] worker parse failed for folder ${folder.id}, using in-main path: ${err instanceof Error ? err.message : String(err)}`,
      )
      scanned = total - work.length
      try {
        for (const task of workTasks) {
          this.requireCurrentFolder(folder)
          const file = task.path
          // Skip files already imported before a mid-stream worker crash.
          if (importSet.has(file) && existingPaths.has(file)) {
            scanned += 1
            if (scanned === total || scanned % 50 === 0) emitProgress()
            continue
          }
          try {
            const md = await readTrackMetadata(file, task.fileStat ? { fileStat: task.fileStat } : undefined)
            pendingBatch.push({ path: file, md })
          } catch (readErr) {
            pendingBatch.push({
              path: file,
              md: null,
              error: readErr instanceof Error ? readErr.message : String(readErr),
            })
          }
          if (pendingBatch.length >= WRITE_BATCH_SIZE) {
            flushBatch()
          }
          scanned += 1
          if (scanned === total || scanned % 50 === 0) emitProgress()
        }
      } finally {
        // Always flush remainder before returning or propagating cancellation/error.
        if (pendingBatch.length > 0) {
          try {
            flushBatch()
          } catch {
            pendingBatch = []
          }
        }
      }
    }
  }

  // Deletes .lrc sidecar files whose matching audio (same basename, any audio
  // extension) no longer exists. Disk-state driven, so it catches both sidecars
  // of removed songs and stray .lrc files that were never tracks. Gated by the
  // deleteOrphanLyrics setting; default off (destructive). Only operates inside
  // the library root and never touches a .lrc whose sibling audio is present.
  private async cleanupOrphanLrc(folder: DbFolder, runId: number, audioFiles: string[]): Promise<void> {
    if (!getLyricsSettings().get().deleteOrphanLyrics) return

    // Audio basenames present, grouped by directory (case-insensitive).
    const stemsByDir = new Map<string, Set<string>>()
    for (const file of audioFiles) {
      const dir = dirname(file)
      const stem = basename(file, extname(file)).toLowerCase()
      let set = stemsByDir.get(dir)
      if (!set) {
        set = new Set<string>()
        stemsByDir.set(dir, set)
      }
      set.add(stem)
    }

    const lrcFiles = await collectLrcFiles(folder.path)
    // Collection is asynchronous; revalidate immediately before the
    // destructive, synchronous unlink phase.
    this.requireCurrentFolder(folder)
    for (const lrc of lrcFiles) {
      const siblings = stemsByDir.get(dirname(lrc))
      if (!isOrphanLrc(basename(lrc), siblings ?? EMPTY_STEMS)) continue
      try {
        unlinkSync(lrc)
        this.repos.libraryScanLog.addEvent({
          runId,
          folderId: folder.id,
          type: 'orphan_lrc_removed',
          path: lrc,
          title: basename(lrc),
          detail: 'No matching audio file',
        })
      } catch (err) {
        this.repos.libraryScanLog.addEvent({
          runId,
          folderId: folder.id,
          type: 'error',
          path: lrc,
          title: basename(lrc),
          detail: `Failed to delete orphan .lrc: ${err instanceof Error ? err.message : String(err)}`,
        })
      }
    }
  }

  private async cleanupOrphanLrcInDirs(
    folder: DbFolder,
    runId: number,
    dirs: Iterable<string>,
  ): Promise<void> {
    if (!getLyricsSettings().get().deleteOrphanLyrics) return
    const lrcCandidates: Array<{ path: string; siblings: Set<string> }> = []
    for (const dir of dirs) {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      const stems = new Set<string>()
      const lrcs: string[] = []
      for (const ent of entries) {
        if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue
        const full = join(dir, ent.name)
        if (isAudioPath(ent.name)) {
          stems.add(basename(ent.name, extname(ent.name)).toLowerCase())
        } else if (extname(ent.name).toLowerCase() === '.lrc') {
          lrcs.push(full)
        }
      }
      for (const lrc of lrcs) lrcCandidates.push({ path: lrc, siblings: stems })
    }
    if (lrcCandidates.length === 0) return

    this.requireCurrentFolder(folder)
    for (const { path: lrc, siblings } of lrcCandidates) {
      if (!isOrphanLrc(basename(lrc), siblings)) continue
      try {
        unlinkSync(lrc)
        this.repos.libraryScanLog.addEvent({
          runId,
          folderId: folder.id,
          type: 'orphan_lrc_removed',
          path: lrc,
          title: basename(lrc),
          detail: 'No matching audio file',
        })
      } catch (err) {
        this.repos.libraryScanLog.addEvent({
          runId,
          folderId: folder.id,
          type: 'error',
          path: lrc,
          title: basename(lrc),
          detail: `Failed to delete orphan .lrc: ${err instanceof Error ? err.message : String(err)}`,
        })
      }
    }
  }

  private resolveEntities(
    md: TrackMetadata,
    ctx?: BatchWriteContext,
  ): { artistId: number; albumId: number; genreId: number | null } {
    const parsedArtist = parseArtistName(md.artist)
    const artistName = parsedArtist.primary || md.artist
    const artistKey = normalizeName(artistName)
    let artistId = ctx?.artistIds.get(artistKey)
    if (artistId === undefined) {
      artistId = this.repos.artists.getOrCreate(artistName).id
      ctx?.artistIds.set(artistKey, artistId)
    }

    const albumArtist = md.albumArtist ?? null
    const albumYear = md.year || null
    const albumKey = JSON.stringify([normalizeName(md.album), albumArtist, albumYear])
    let albumId = ctx?.albumIds.get(albumKey)
    if (albumId === undefined) {
      albumId = this.repos.albums.getOrCreate(md.album, albumArtist, albumYear).id
      ctx?.albumIds.set(albumKey, albumId)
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
      if (!ctx || !ctx.enrichedAlbums.has(enrichKey)) {
        this.repos.albums.enrichReleaseMetadata(albumId, md)
        ctx?.enrichedAlbums.add(enrichKey)
      }
    }

    let genreId: number | null = null
    if (md.genre) {
      const genreKey = normalizeName(md.genre)
      const cachedGenreId = ctx?.genreIds.get(genreKey)
      if (cachedGenreId !== undefined) {
        genreId = cachedGenreId
      } else {
        genreId = this.repos.genres.getOrCreate(md.genre).id
        ctx?.genreIds.set(genreKey, genreId)
      }
    }

    return { artistId, albumId, genreId }
  }

  // DB write for a newly-imported track (synchronous; runs inside a batch
  // transaction in main). May throw — callers wrap in try/catch and record a skip.
  private applyImportedMetadata(
    folderId: number,
    filePath: string,
    md: TrackMetadata,
    runId: number,
    counts: ScanCounts,
    ctx: BatchWriteContext,
    existingPaths: Set<string>,
  ): void {
    requirePathInsideLocalLibrary(ctx.folder, filePath)
    // Idempotency guard: if the worker crashes mid-stream the in-main fallback
    // re-processes remaining items; never insert the same (UNIQUE) path twice.
    if (existingPaths.has(filePath)) return
    const { artistId, albumId, genreId } = this.resolveEntities(md, ctx)
    const row = buildTrackInsert(md, filePath, folderId, albumId, artistId, genreId)
    const trackId = this.repos.tracks.insert(row)
    existingPaths.add(filePath)
    if (trackId === 0) return
    counts.added += 1
    ctx.addedTrackIds.push(trackId)
    this.repos.libraryScanLog.addEvent({
      runId,
      folderId,
      type: 'added',
      path: filePath,
      title: md.title,
    })
  }

  private recordImportSkip(folderId: number, filePath: string, runId: number, counts: ScanCounts, err: unknown): void {
    counts.skipped += 1
    this.repos.libraryScanLog.addEvent({
      runId,
      folderId,
      type: 'skipped',
      path: filePath,
      title: basename(filePath),
      detail: err instanceof Error ? err.message : String(err),
    })
  }

  private applyRefreshedMetadata(
    track: DbTrack,
    md: TrackMetadata,
    runId: number,
    counts: ScanCounts,
    ctx: BatchWriteContext,
  ): void {
    const current = this.repos.tracks.getById(track.id)
    if (!current) throw new Error(`Track ${track.id} no longer exists`)
    requireLocalLibraryTrackPath({
      track: current,
      folder: current.folder_id === ctx.folder.id ? ctx.folder : this.repos.folders.getById(current.folder_id),
      expectedPath: track.path,
      label: 'Library scan track',
    })
    this.updateTrackMetadata(current, md, ctx)
    counts.updated += 1
    this.repos.libraryScanLog.addEvent({
      runId,
      folderId: current.folder_id,
      type: 'updated',
      path: current.path,
      title: md.title,
    })
  }

  private recordRefreshSkip(track: DbTrack, runId: number, counts: ScanCounts, err: unknown): void {
    counts.skipped += 1
    this.repos.libraryScanLog.addEvent({
      runId,
      folderId: track.folder_id,
      type: 'skipped',
      path: track.path,
      title: track.title,
      detail: err instanceof Error ? err.message : String(err),
    })
  }

  private updateTrackMetadata(track: DbTrack, md: TrackMetadata, ctx?: BatchWriteContext): void {
    const { artistId, albumId, genreId } = this.resolveEntities(md, ctx)

    this.repos.tracks.updateMetadata({
      id: track.id,
      title: md.title,
      artist: md.artist,
      album: md.album,
      albumArtist: md.albumArtist,
      composer: md.composer,
      genre: md.genre,
      year: md.year,
      trackNumber: md.trackNumber,
      totalTracks: md.totalTracks,
      discNumber: md.discNumber,
      totalDiscs: md.totalDiscs,
      compilation: md.isCompilation ? 1 : 0,
      releaseDate: md.releaseDate,
      originalReleaseDate: md.originalReleaseDate,
      mediaType: md.mediaType,
      extendedMetadata: serializeTrackExtendedMetadata(md),
      duration: md.duration,
      format: md.format,
      codec: md.codec,
      bitrate: md.bitrate,
      sampleRate: md.sampleRate,
      channels: md.channels,
      bitDepth: md.bitDepth,
      fileSize: md.fileSize,
      bpm: md.bpm,
      musicalKey: md.musicalKey,
      dateModified: md.dateModified,
      artworkPath: md.artwork?.filename ?? track.artwork_path,
      filename: basename(track.path),
      artistId,
      albumId,
      genreId,
    })
  }

  private requireCurrentFolder(expected: DbFolder): DbFolder {
    const current = this.repos.folders.getById(expected.id)
    requireCurrentLocalLibraryFolder(expected, current)
    return current!
  }

  private purgeOldLogs(): void {
    this.repos.libraryScanLog.purgeOlderThan(getLibraryScanSettings().getRetentionDays())
  }
}

let instance: LibraryReconciler | null = null

export function getLibraryReconciler(): LibraryReconciler {
  if (!instance) instance = new LibraryReconciler()
  return instance
}
