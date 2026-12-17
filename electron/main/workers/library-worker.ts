// Library worker — runs as an Electron utilityProcess (a dedicated Node process)
// so the heavy, mostly-synchronous disk reading never blocks the main process
// event loop (which would freeze/blank the window).
//
// It is pure compute: NO database, NO Electron `app`, NO BrowserWindow. It only
// reads files and returns plain serializable data. The main process owns the DB
// and all renderer broadcasts. Keep this module's import graph free of anything
// that pulls in `electron`/the DB (see ArtworkCache's lazy require).

import type { MessagePortMain } from 'electron'
import { extname } from 'node:path'
import { readTrackMetadata } from '../library/MetadataExtractor'
import { setArtworkDir } from '../library/ArtworkCache'
import { collectLibraryFilesWithStats, LibraryCollectionError } from '../library/libraryFileCollector'
import { readEmbeddedLyrics } from '../lyrics/providers/EmbeddedLyricsProvider'
import { readSidecarLrc } from '../lyrics/providers/SidecarLrcProvider'
import { lyricsViewToIndexEntry, viewFromDiskReads } from '../lyrics/lyricsLibraryOverview'
import type {
  LyricsBatchItem,
  MetadataBatchItem,
  WorkerRequest,
  WorkerResponse,
} from './protocol'

// utilityProcess injects `parentPort` onto the global process. Node's own types
// don't know about it; the type-only `electron` import is erased at build time.
const parentPort = (process as unknown as { parentPort: MessagePortMain }).parentPort

// Sliding concurrency pool for metadata parsing (music-metadata is async I/O
// bound). A slow file only occupies 1 slot instead of stalling an entire chunk.
const METADATA_CONCURRENCY = 8
// Micro-batch streamed IPC items to cut postMessage + structured-clone overhead
// while still flushing promptly (every ~100ms) for smooth progress feedback.
const STREAM_BATCH_SIZE = 40
const STREAM_FLUSH_MS = 100
// Yield the worker event loop periodically during synchronous lyrics scans so
// queued messages (and concurrent metadata/walk requests) stay responsive.
const YIELD_EVERY = 25

function post(msg: WorkerResponse): void {
  parentPort.postMessage(msg)
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function postError(id: number, err: unknown): void {
  if (err instanceof LibraryCollectionError) {
    post({
      kind: 'error',
      id,
      message: err.message,
      errorName: err.name,
      errorPath: err.path,
    })
    return
  }
  post({ kind: 'error', id, message: errMessage(err) })
}

async function handleParseMetadata(req: Extract<WorkerRequest, { kind: 'parseMetadata' }>): Promise<void> {
  const { id, files } = req
  const total = files.length
  if (total === 0) {
    post({ kind: 'done', id })
    return
  }

  let nextIndex = 0
  let done = 0
  let buffer: MetadataBatchItem[] = []
  let flushTimer: NodeJS.Timeout | null = null

  const flush = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (buffer.length === 0) return
    const items = buffer
    buffer = []
    post({ kind: 'metadataBatch', id, items })
    post({ kind: 'progress', id, done, total })
  }

  const scheduleFlush = (): void => {
    if (buffer.length >= STREAM_BATCH_SIZE) {
      flush()
    } else if (!flushTimer) {
      flushTimer = setTimeout(flush, STREAM_FLUSH_MS)
    }
  }

  const runSlot = async (): Promise<void> => {
    while (nextIndex < total) {
      const idx = nextIndex++
      const item = files[idx]
      const file = typeof item === 'string' ? item : item.path
      const fileStat = typeof item === 'string' ? undefined : item.fileStat
      try {
        const md = await readTrackMetadata(file, fileStat ? { fileStat } : undefined)
        buffer.push({ path: file, md })
      } catch (err) {
        buffer.push({ path: file, md: null, error: errMessage(err) })
      }
      done += 1
      scheduleFlush()
    }
  }

  try {
    const slots = Math.min(METADATA_CONCURRENCY, total)
    await Promise.all(Array.from({ length: slots }, () => runSlot()))
    flush()
    post({ kind: 'done', id })
  } finally {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }
}

async function handleScanLyrics(req: Extract<WorkerRequest, { kind: 'scanLyrics' }>): Promise<void> {
  const { id, tracks } = req
  const total = tracks.length
  let done = 0
  let buffer: LyricsBatchItem[] = []
  let lastFlushAt = Date.now()

  const flush = (): void => {
    if (buffer.length === 0) return
    const items = buffer
    buffer = []
    lastFlushAt = Date.now()
    post({ kind: 'lyricsBatch', id, items })
    post({ kind: 'progress', id, done, total })
  }

  for (const t of tracks) {
    let entry
    try {
      const sidecar = readSidecarLrc(t.path)
      const embedded = sidecar ? null : readEmbeddedLyrics(t.path)
      entry = lyricsViewToIndexEntry(viewFromDiskReads(t.trackId, sidecar, embedded))
    } catch {
      // A read failure resolves the track to an empty 'none' entry rather than
      // aborting the whole scan.
      entry = lyricsViewToIndexEntry(viewFromDiskReads(t.trackId, null, null))
    }
    buffer.push({ trackId: t.trackId, entry })
    done += 1
    if (buffer.length >= STREAM_BATCH_SIZE || Date.now() - lastFlushAt >= STREAM_FLUSH_MS) {
      flush()
    }
    if (done % YIELD_EVERY === 0) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
  flush()
  post({ kind: 'done', id })
}

async function handleCollectAudioWithStats(
  req: Extract<WorkerRequest, { kind: 'collectAudioWithStats' }>,
): Promise<void> {
  const extSet = new Set(req.audioExtensions.map(ext => ext.toLowerCase()))
  const files = await collectLibraryFilesWithStats(
    req.root,
    name => extSet.has(extname(name).toLowerCase()),
  )
  post({ kind: 'collectedAudio', id: req.id, files })
  post({ kind: 'done', id: req.id })
}

parentPort.on('message', (event: { data: WorkerRequest }) => {
  const req = event.data
  switch (req.kind) {
    case 'init':
      setArtworkDir(req.artworkDir)
      post({ kind: 'ready', id: req.id })
      return
    case 'parseMetadata':
      void handleParseMetadata(req).catch(err => postError(req.id, err))
      return
    case 'scanLyrics':
      void handleScanLyrics(req).catch(err => postError(req.id, err))
      return
    case 'collectAudioWithStats':
      void handleCollectAudioWithStats(req).catch(err => postError(req.id, err))
      return
  }
})

// Last-resort logging so a stray throw doesn't take the worker down silently.
process.on('uncaughtException', err => console.error('[library-worker] uncaughtException:', err))
process.on('unhandledRejection', reason => console.error('[library-worker] unhandledRejection:', reason))
