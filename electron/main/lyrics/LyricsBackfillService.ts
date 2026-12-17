import type { DbTrack } from '@shared/types/db'
import { getRepos, type Repos } from '../db/repositories'
import { broadcast } from '../ipc/events'
import { getLibraryWorkerClient } from '../workers/LibraryWorkerClient'
import { shouldBackfill } from './backfillCandidate'
import { getLyricsIndexService } from './LyricsIndexService'
import { lyricsViewToIndexEntry } from './lyricsLibraryOverview'
import { getLyricsService } from './LyricsService'
import { getLyricsSettings } from './LyricsSettings'

// How many tracks we fetch lyrics for at once. Kept <= the provider's own
// MAX_CONCURRENT so we never build a deep backlog inside its rate limiter.
const BACKFILL_CONCURRENCY = 2
// Pause between fetches per worker so a large initial sweep drips rather than
// saturating LRCLIB even within the provider's limits.
const BACKFILL_GAP_MS = 250
// Fallback chunk size when the library worker is unavailable so in-main disk
// checks yield frequently to the event loop.
const FALLBACK_SWEEP_YIELD_EVERY = 10

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const yieldEventLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

interface UnindexedTrack {
  track: DbTrack
  folderId: number
  folderPath: string
}

// Proactively fills in missing lyrics in the background. Two entry points:
//   - enqueue(trackId): called from the import path for each freshly-added track
//   - sweepExistingLibrary(): one-time pass over the existing catalog on startup
// Distinct from the renderer's lyricsAutoFetch, which fetches on playback. This
// service is main-driven and never tied to playback. Both honor the same
// LyricsSettings.backgroundFetch toggle. Gating happens at drain time, so
// flipping the setting off stops network activity immediately.
export class LyricsBackfillService {
  private repos: Repos
  private queue: number[] = []
  private queued = new Set<number>() // ids currently in the queue or in flight
  private seen = new Set<number>() // ids attempted this session (skip on retry)
  private workers = 0
  private stopped = false
  private sweepDone = false
  private sweeping = false
  private total = 0
  private done = 0
  private found = 0

  constructor() {
    this.repos = getRepos()
  }

  start(): void {
    this.stopped = false
  }

  stop(): void {
    this.stopped = true
    this.queue.length = 0
    this.queued.clear()
  }

  // Called for every newly-imported track. Cheap no-op when the feature is off
  // (avoids accumulating an unbounded queue during long disabled sessions; the
  // toggle-on path re-sweeps the whole library anyway).
  enqueue(trackId: number): void {
    if (trackId <= 0 || this.stopped) return
    if (!getLyricsSettings().get().backgroundFetch) return
    if (this.queued.has(trackId) || this.seen.has(trackId)) return
    this.queued.add(trackId)
    this.queue.push(trackId)
    this.ensureWorkers()
  }

  // One-time non-blocking sweep over the existing library. Reads known lyrics
  // status from LyricsIndexService first and offloads any unindexed tracks to
  // LibraryWorkerClient.scanLyrics() so startup never blocks the main thread.
  // Signature stays void for callers in electron/main/index.ts and IPC.
  sweepExistingLibrary(): void {
    if (this.stopped || this.sweepDone || this.sweeping) return
    if (!getLyricsSettings().get().backgroundFetch) return
    this.sweeping = true
    void this.runSweep()
      .catch(err => {
        console.warn('[lyrics-backfill] library sweep failed:', err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        this.sweeping = false
      })
  }

  private async runSweep(): Promise<void> {
    // Yield once so the caller returns immediately without delaying startup.
    await yieldEventLoop()
    if (this.stopped || !getLyricsSettings().get().backgroundFetch) return

    const lyricsIndex = getLyricsIndexService()
    const unindexed: UnindexedTrack[] = []
    const readyIds: number[] = []

    const folders = this.repos.folders.list()
    for (const folder of folders) {
      if (this.stopped || !getLyricsSettings().get().backgroundFetch) return
      if (folder.provider !== 'local' || folder.role !== 'library') continue
      const tracks = this.repos.tracks.getByFolder(folder.id)
      for (const track of tracks) {
        if (this.queued.has(track.id) || this.seen.has(track.id)) continue
        const indexed = lyricsIndex.lookup(folder.id, folder.path, track.path)
        if (indexed !== null) {
          if (shouldBackfill(indexed.status)) readyIds.push(track.id)
        } else {
          unindexed.push({ track, folderId: folder.id, folderPath: folder.path })
        }
      }
      await yieldEventLoop()
    }

    if (this.stopped || !getLyricsSettings().get().backgroundFetch) return

    this.done = 0
    this.found = 0
    this.total = this.queue.length
    for (const id of readyIds) {
      this.enqueueCandidate(id)
    }
    this.ensureWorkers()

    if (unindexed.length > 0 && !this.stopped && getLyricsSettings().get().backgroundFetch) {
      const byId = new Map<number, UnindexedTrack>(unindexed.map(item => [item.track.id, item]))
      const scannedIds = new Set<number>()
      try {
        await getLibraryWorkerClient().scanLyrics(
          unindexed.map(item => ({ trackId: item.track.id, path: item.track.path })),
          (trackId, entry) => {
            scannedIds.add(trackId)
            const item = byId.get(trackId)
            if (item) {
              lyricsIndex.set(item.folderId, item.folderPath, item.track.path, entry)
            }
            if (!this.stopped && getLyricsSettings().get().backgroundFetch && shouldBackfill(entry.status)) {
              this.enqueueCandidate(trackId)
              this.ensureWorkers()
            }
          },
        )
      } catch (err) {
        console.warn(
          `[lyrics-backfill] worker lyrics scan failed, using yielded in-main fallback: ${err instanceof Error ? err.message : String(err)}`,
        )
        const svc = getLyricsService()
        let sinceYield = 0
        for (const item of unindexed) {
          if (this.stopped || !getLyricsSettings().get().backgroundFetch) return
          if (scannedIds.has(item.track.id)) continue
          if (this.queued.has(item.track.id) || this.seen.has(item.track.id)) continue
          const view = svc.getForTrack(item.track.id)
          lyricsIndex.set(item.folderId, item.folderPath, item.track.path, lyricsViewToIndexEntry(view))
          if (shouldBackfill(view.status)) {
            this.enqueueCandidate(item.track.id)
            this.ensureWorkers()
          }
          if (++sinceYield >= FALLBACK_SWEEP_YIELD_EVERY) {
            sinceYield = 0
            await yieldEventLoop()
          }
        }
      }
    }

    if (!this.stopped && getLyricsSettings().get().backgroundFetch) {
      this.sweepDone = true
    }
  }

  private enqueueCandidate(trackId: number): void {
    if (this.queued.has(trackId) || this.seen.has(trackId)) return
    this.queued.add(trackId)
    this.queue.push(trackId)
    this.total += 1
  }

  private ensureWorkers(): void {
    while (this.workers < BACKFILL_CONCURRENCY && this.queue.length > 0) {
      this.workers++
      void this.drain()
    }
  }

  private async drain(): Promise<void> {
    const svc = getLyricsService()
    try {
      while (!this.stopped) {
        // Re-read the toggle every iteration: turning it off drops the queue and
        // halts further network calls at once. Clear sweepDone so re-enabling
        // resumes the sweep over whatever was left unprocessed (the `seen` set
        // still prevents re-attempting tracks already tried this session).
        if (!getLyricsSettings().get().backgroundFetch) {
          this.queue.length = 0
          this.queued.clear()
          this.sweepDone = false
          break
        }
        const id = this.queue.shift()
        if (id === undefined) break
        this.queued.delete(id)
        this.seen.add(id)
        try {
          // A sidecar may have appeared between enqueue and now; re-check so we
          // never spend a request on a track that already resolved.
          if (shouldBackfill(svc.getForTrack(id).status)) {
            const view = await svc.fetchOnline(id)
            if (
              view.status === 'found_synced' ||
              view.status === 'found_plain' ||
              view.status === 'instrumental'
            ) {
              this.found++
              broadcast('lyrics:changed', { trackId: id })
            }
          }
        } catch {
          // best-effort: a failed fetch just moves on
        }
        this.done++
        broadcast('lyrics:backfill:progress', {
          done: this.done,
          total: this.total,
          found: this.found,
          queued: this.queue.length,
        })
        if (this.queue.length > 0) await sleep(BACKFILL_GAP_MS)
      }
    } finally {
      this.workers--
    }
  }
}

let instance: LyricsBackfillService | null = null

export function getLyricsBackfillService(): LyricsBackfillService {
  if (!instance) instance = new LyricsBackfillService()
  return instance
}
