// Main-process client for the library worker (utilityProcess). Owns the worker's
// lifecycle and multiplexes request/response + streamed progress over the single
// built-in message channel (one peer, so MessageChannelMain isn't needed).
//
// Design notes:
// - Lazy spawn on first use; shuts down after IDLE_SHUTDOWN_MS with no active
//   jobs so the worker doesn't hold 30–60 MB RSS forever, respawning
//   transparently on the next request.
// - Every heavy call degrades gracefully: on init timeout / crash / disabled the
//   returned promise rejects, and callers fall back to their in-main path.
// - The worker is DB-free; this client passes it only file paths and resolved
//   directories, and the main process does all DB writes from the streamed items.

import { app, utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TrackMetadata } from '../library/MetadataExtractor'
import { LibraryCollectionError, type CollectedFileEntry } from '../library/libraryFileCollector'
import type { LyricsIndexEntry } from '@shared/types/lyrics-index'
import type {
  LyricsScanTask,
  MetadataParseTask,
  WorkerRequest,
  WorkerResponse,
} from './protocol'

// Bundled into out/main/index.js, so this resolves to out/main/ — the same dir
// the worker entry is emitted to (out/main/library-worker.js).
const dirname = fileURLToPath(new URL('.', import.meta.url))
const WORKER_PATH = join(dirname, 'library-worker.js')

const INIT_TIMEOUT_MS = 10_000
// Reclaim worker RSS after 60s of inactivity with 0 active jobs.
const IDLE_SHUTDOWN_MS = 60_000
// After this many unexpected exits in a session, stop trying and let every
// caller fall back to the in-main path for the rest of the session.
const MAX_CRASHES = 3

interface Pending {
  resolve: () => void
  reject: (err: Error) => void
  onMessage: (msg: WorkerResponse) => void
}

export type MetadataItemHandler = (path: string, md: TrackMetadata | null, error?: string) => void
export type LyricsEntryHandler = (trackId: number, entry: LyricsIndexEntry) => void
export type ProgressHandler = (done: number, total: number) => void

class LibraryWorkerClient {
  private child: UtilityProcess | null = null
  private readyPromise: Promise<void> | null = null
  private pending = new Map<number, Pending>()
  private intentionalExits = new WeakSet<UtilityProcess>()
  private idleTimer: NodeJS.Timeout | null = null
  private nextId = 1
  private crashCount = 0
  private disposing = false

  // True once the worker has crashed too many times; callers should fall back.
  get disabled(): boolean {
    return this.crashCount >= MAX_CRASHES
  }

  // Parse music metadata for `files` off the main thread. Streams results in
  // micro-batches (artwork already saved to disk by the worker) and invokes
  // `onItem` for each entry so the caller can batch DB writes in main.
  async parseMetadata(
    files: Array<string | MetadataParseTask>,
    onItem: MetadataItemHandler,
    onProgress?: ProgressHandler,
  ): Promise<void> {
    if (files.length === 0) return
    await this.send(
      id => ({ kind: 'parseMetadata', id, files }),
      msg => {
        if (msg.kind === 'metadataBatch') {
          for (const item of msg.items) onItem(item.path, item.md, item.error)
        } else if (msg.kind === 'metadataItem') {
          onItem(msg.path, msg.md, msg.error)
        } else if (msg.kind === 'progress') {
          onProgress?.(msg.done, msg.total)
        }
      },
    )
  }

  // Read lyrics presence (sidecar + embedded) for `tracks` off the main thread.
  async scanLyrics(tracks: LyricsScanTask[], onEntry: LyricsEntryHandler, onProgress?: ProgressHandler): Promise<void> {
    if (tracks.length === 0) return
    await this.send(
      id => ({ kind: 'scanLyrics', id, tracks }),
      msg => {
        if (msg.kind === 'lyricsBatch') {
          for (const item of msg.items) onEntry(item.trackId, item.entry)
        } else if (msg.kind === 'lyricsItem') {
          onEntry(msg.trackId, msg.entry)
        } else if (msg.kind === 'progress') {
          onProgress?.(msg.done, msg.total)
        }
      },
    )
  }

  // Walk a library root and async-stat every matching audio file off the main
  // thread. Reconstructs LibraryCollectionError on unreadable directories so
  // callers preserve the catalog.
  async collectAudioWithStats(root: string, audioExtensions: string[]): Promise<CollectedFileEntry[]> {
    let files: CollectedFileEntry[] = []
    await this.send(
      id => ({ kind: 'collectAudioWithStats', id, root, audioExtensions }),
      msg => {
        if (msg.kind === 'collectedAudio') files = msg.files
      },
    )
    return files
  }

  dispose(): void {
    this.disposing = true
    this.clearIdleTimer()
    this.rejectAll(new Error('library worker disposed'))
    const child = this.child
    this.child = null
    this.readyPromise = null
    if (child) {
      this.intentionalExits.add(child)
      child.kill()
    }
  }

  // --- internals ----------------------------------------------------------

  private async send(build: (id: number) => WorkerRequest, onMessage: (msg: WorkerResponse) => void): Promise<void> {
    if (this.disabled) throw new Error('library worker disabled after repeated crashes')
    this.clearIdleTimer()
    await this.ensureReady()
    const child = this.child
    if (!child) throw new Error('library worker is not running')
    this.clearIdleTimer()
    const id = this.nextId++
    return new Promise<void>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onMessage })
      child.postMessage(build(id))
    })
  }

  private ensureReady(): Promise<void> {
    if (this.readyPromise) return this.readyPromise
    this.readyPromise = this.spawn()
    return this.readyPromise
  }

  private spawn(): Promise<void> {
    const child = utilityProcess.fork(WORKER_PATH, [], {
      serviceName: 'crate-library-worker',
      // Forward worker stdout/stderr to the main log; ignore stdin.
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    this.child = child
    this.disposing = false
    child.on('message', (msg: WorkerResponse) => {
      if (this.child !== child) return
      this.dispatch(msg)
    })
    child.on('exit', code => this.onExit(child, code))

    return new Promise<void>((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (this.child === child) {
          this.intentionalExits.add(child)
          this.child = null
          this.readyPromise = null
          child.kill()
        }
        reject(new Error('library worker init timed out'))
      }, INIT_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: () => { clearTimeout(timer); resolve() },
        reject: err => { clearTimeout(timer); reject(err) },
        onMessage: () => {},
      })
      // Post init only once the child is up so the message isn't dropped.
      child.once('spawn', () => {
        if (this.child !== child) return
        child.postMessage({ kind: 'init', id, artworkDir: join(app.getPath('userData'), 'artwork') })
      })
    })
  }

  private dispatch(msg: WorkerResponse): void {
    const p = this.pending.get(msg.id)
    if (!p) return
    if (msg.kind === 'ready' || msg.kind === 'done') {
      this.pending.delete(msg.id)
      p.resolve()
      this.scheduleIdleShutdownIfQuiet()
    } else if (msg.kind === 'error') {
      this.pending.delete(msg.id)
      const err =
        msg.errorName === 'LibraryCollectionError' && msg.errorPath
          ? new LibraryCollectionError(msg.errorPath, new Error(msg.message))
          : new Error(msg.message)
      p.reject(err)
      this.scheduleIdleShutdownIfQuiet()
    } else {
      p.onMessage(msg)
    }
  }

  private onExit(child: UtilityProcess, code: number | undefined): void {
    const wasIntentional = this.intentionalExits.has(child) || this.disposing
    if (this.child === child) {
      this.child = null
      this.readyPromise = null
      this.clearIdleTimer()
      this.rejectAll(new Error(`library worker exited (code ${code ?? 'unknown'})`))
    }
    if (!wasIntentional) {
      this.crashCount += 1
      console.error(`[library-worker] exited unexpectedly (code ${code ?? 'unknown'}), crash #${this.crashCount}`)
    }
    if (!this.child) this.disposing = false
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleShutdownIfQuiet(): void {
    if (this.pending.size > 0 || !this.child || this.disposing) return
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.shutdownIdle()
    }, IDLE_SHUTDOWN_MS)
    this.idleTimer.unref?.()
  }

  private shutdownIdle(): void {
    if (this.pending.size > 0 || !this.child || this.disposing) return
    const child = this.child
    this.intentionalExits.add(child)
    this.child = null
    this.readyPromise = null
    child.kill()
  }

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }
}

let instance: LibraryWorkerClient | null = null
export function getLibraryWorkerClient(): LibraryWorkerClient {
  return (instance ??= new LibraryWorkerClient())
}
