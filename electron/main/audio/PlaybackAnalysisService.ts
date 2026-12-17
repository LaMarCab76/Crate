import { statSync } from 'node:fs'
import { getRepos } from '../db/repositories'
import {
  PLAYBACK_ANALYSIS_VERSION,
  type TrackCacheFingerprint,
  type TrackLoudnessMeta,
} from '../db/repositories/PlaybackAnalysisRepo'
import { getAudioEngine } from './AudioEngine'
import { decodeTableBarsAnalysis, decodeWaveformAnalysis } from './PlaybackDecode'
import type { DbTrack } from '@shared/types/db'
import type { PlaybackAnalysisResult, PlaybackCacheStats, PlaybackTableBarsResult } from '@shared/types/ipc-contract'
import { requireLocalLibraryTrackPath } from '../library/localLibraryTrackGuard'
import { requireFilesystemPlaybackAnalysisPath } from './playbackAnalysisSafety'

const DEFAULT_BUCKETS = 1200
// Short-lived layer over the persistent DB cache, mainly for tracks that are
// not in the library (device playback) and therefore can't be stored.
const MEMORY_CACHE_MAX = 50

interface PendingDecodeContext {
  path: string
  fileSize: number | null
  fileMtimeMs: number | null
  knownDurationSec: number | null
}

let service: PlaybackAnalysisService | null = null
let pendingDecodeContext: PendingDecodeContext | null = null

function takePendingDecodeContext(path: string): PendingDecodeContext | null {
  if (pendingDecodeContext && pendingDecodeContext.path === path) {
    const ctx = pendingDecodeContext
    pendingDecodeContext = null
    return ctx
  }
  return null
}

function memoryCacheKey(path: string, kind: string, ctx?: PendingDecodeContext | null): string {
  if (ctx && ctx.fileSize != null && ctx.fileMtimeMs != null) {
    return `${path}:${kind}:${ctx.fileSize}:${Math.round(ctx.fileMtimeMs)}`
  }
  try {
    const st = statSync(path)
    return `${path}:${kind}:${st.size}:${Math.round(st.mtimeMs)}`
  } catch {
    return `${path}:${kind}`
  }
}

function remember<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.size >= MEMORY_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
  return value
}

const analysisMemory = new Map<string, PlaybackAnalysisResult>()
const tableBarsMemory = new Map<string, PlaybackTableBarsResult>()

async function decodeAnalysis(path: string, buckets: number): Promise<PlaybackAnalysisResult> {
  const ctx = takePendingDecodeContext(path)
  const key = memoryCacheKey(path, String(buckets), ctx)
  const cached = analysisMemory.get(key)
  if (cached) return { ...cached, source: 'decoded' }
  const decoded = await decodeWaveformAnalysis(path, buckets, { knownDurationSec: ctx?.knownDurationSec })
  return remember(analysisMemory, key, { ...decoded, analysisVersion: PLAYBACK_ANALYSIS_VERSION, source: 'decoded' })
}

async function decodeTableBars(path: string): Promise<PlaybackTableBarsResult> {
  const ctx = takePendingDecodeContext(path)
  const key = memoryCacheKey(path, 'table-bars', ctx)
  const cached = tableBarsMemory.get(key)
  if (cached) return { ...cached, source: 'decoded' }
  const decoded = await decodeTableBarsAnalysis(path, { knownDurationSec: ctx?.knownDurationSec })
  return remember(tableBarsMemory, key, { ...decoded, analysisVersion: PLAYBACK_ANALYSIS_VERSION, source: 'decoded' })
}

function normalizeBuckets(buckets: number | undefined): number {
  const n = Number(buckets)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BUCKETS
  return Math.max(128, Math.min(6000, Math.floor(n)))
}

function fingerprintFor(track: DbTrack): TrackCacheFingerprint {
  requireFilesystemPlaybackAnalysisPath(track.path, track.provider)
  try {
    const st = statSync(track.path)
    return {
      fileSize: st.size,
      fileMtimeMs: Math.round(st.mtimeMs),
      trackDateModified: track.date_modified ?? null,
    }
  } catch {
    return {
      fileSize: track.file_size ?? null,
      fileMtimeMs: null,
      trackDateModified: track.date_modified ?? null,
    }
  }
}

export class PlaybackAnalysisService {
  private inflight = new Map<string, Promise<PlaybackAnalysisResult>>()
  private tableBarsInflight = new Map<string, Promise<PlaybackTableBarsResult>>()
  private onCacheStatsChanged: ((stats: PlaybackCacheStats) => void) | null = null

  setOnCacheStatsChanged(cb: ((stats: PlaybackCacheStats) => void) | null): void {
    this.onCacheStatsChanged = cb
  }

  getLoudnessMeta(
    path: string,
    buckets?: number,
    trackId?: number | null,
    knownTrack?: DbTrack | null,
  ): TrackLoudnessMeta {
    requireFilesystemPlaybackAnalysisPath(path, knownTrack?.provider)
    const resolved = this.resolveTrack(path, trackId, knownTrack)
    if (!resolved) return { peakDb: null, drApprox: null, hasRow: false }
    const current = this.requireCurrentLocalTrack(resolved, true)
    return getRepos().playbackAnalysis.getLoudnessMeta(
      current,
      normalizeBuckets(buckets),
      fingerprintFor(current),
    )
  }

  getCached(
    path: string,
    buckets?: number,
    trackId?: number | null,
    knownTrack?: DbTrack | null,
  ): PlaybackAnalysisResult | null {
    requireFilesystemPlaybackAnalysisPath(path, knownTrack?.provider)
    const resolved = this.resolveTrack(path, trackId, knownTrack)
    if (!resolved) return null
    const current = this.requireCurrentLocalTrack(resolved, true)
    return getRepos().playbackAnalysis.getValid(
      current,
      normalizeBuckets(buckets),
      fingerprintFor(current),
    )
  }

  async ensure(
    path: string,
    buckets?: number,
    trackId?: number | null,
    knownTrack?: DbTrack | null,
  ): Promise<PlaybackAnalysisResult> {
    requireFilesystemPlaybackAnalysisPath(path, knownTrack?.provider)
    const resolved = this.resolveTrack(path, trackId, knownTrack)
    const normalizedBuckets = normalizeBuckets(buckets)
    if (!resolved) {
      return decodeAnalysis(path, normalizedBuckets)
    }

    const current = this.requireCurrentLocalTrack(resolved, true)
    const fingerprint = fingerprintFor(current)
    const cached = getRepos().playbackAnalysis.getValid(current, normalizedBuckets, fingerprint)
    if (cached) return cached

    const key = `${resolved.id}:${normalizedBuckets}`
    const existing = this.inflight.get(key)
    if (existing) return existing

    const promise = this.decodeAndStore(resolved, normalizedBuckets, { current, fingerprint })
      .finally(() => this.inflight.delete(key))
    this.inflight.set(key, promise)
    return promise
  }

  getCachedTableBars(
    path: string,
    trackId?: number | null,
    knownTrack?: DbTrack | null,
  ): PlaybackTableBarsResult | null {
    requireFilesystemPlaybackAnalysisPath(path, knownTrack?.provider)
    const resolved = this.resolveTrack(path, trackId, knownTrack)
    if (!resolved) return null
    const current = this.requireCurrentLocalTrack(resolved, true)
    return getRepos().playbackAnalysis.getValidTableBars(
      current,
      fingerprintFor(current),
    )
  }

  async ensureTableBars(
    path: string,
    trackId?: number | null,
    knownTrack?: DbTrack | null,
  ): Promise<PlaybackTableBarsResult> {
    requireFilesystemPlaybackAnalysisPath(path, knownTrack?.provider)
    const resolved = this.resolveTrack(path, trackId, knownTrack)
    if (!resolved) {
      return decodeTableBars(path)
    }

    const current = this.requireCurrentLocalTrack(resolved, true)
    const fingerprint = fingerprintFor(current)
    const cached = getRepos().playbackAnalysis.getValidTableBars(current, fingerprint)
    if (cached) return cached

    const key = `${resolved.id}:table-bars`
    const existing = this.tableBarsInflight.get(key)
    if (existing) return existing

    const promise = this.decodeAndStoreTableBars(resolved, { current, fingerprint })
      .finally(() => this.tableBarsInflight.delete(key))
    this.tableBarsInflight.set(key, promise)
    return promise
  }

  stats(): PlaybackCacheStats {
    return getRepos().playbackAnalysis.stats()
  }

  setMaxBytes(maxBytes: number): PlaybackCacheStats {
    return getRepos().playbackAnalysis.setMaxBytes(maxBytes, this.currentTrackId())
  }

  clear(): PlaybackCacheStats {
    return getRepos().playbackAnalysis.clear()
  }

  private knownDurationFor(track: DbTrack): number | null {
    const engine = getAudioEngine()
    if (engine.getCurrentPath() === track.path) {
      const streamDuration = engine.getStreamInfo()?.duration
      if (typeof streamDuration === 'number' && Number.isFinite(streamDuration) && streamDuration > 0) {
        return streamDuration
      }
    }
    return typeof track.duration === 'number' && Number.isFinite(track.duration) && track.duration > 0
      ? track.duration
      : null
  }

  private async decodeAndStore(
    track: DbTrack,
    buckets: number,
    prefetched?: { current: DbTrack; fingerprint: TrackCacheFingerprint },
  ): Promise<PlaybackAnalysisResult> {
    const current = prefetched?.current ?? this.requireCurrentLocalTrack(track)
    const fingerprint = prefetched?.fingerprint ?? fingerprintFor(current)
    pendingDecodeContext = {
      path: current.path,
      fileSize: fingerprint.fileSize,
      fileMtimeMs: fingerprint.fileMtimeMs,
      knownDurationSec: this.knownDurationFor(current),
    }
    let normalized: PlaybackAnalysisResult
    try {
      normalized = await decodeAnalysis(current.path, buckets)
    } finally {
      if (pendingDecodeContext?.path === current.path) pendingDecodeContext = null
    }
    const stats = getRepos().playbackAnalysis.save(current, fingerprint, normalized, [current.id, this.currentTrackId()])
    this.onCacheStatsChanged?.(stats)
    return normalized
  }

  private async decodeAndStoreTableBars(
    track: DbTrack,
    prefetched?: { current: DbTrack; fingerprint: TrackCacheFingerprint },
  ): Promise<PlaybackTableBarsResult> {
    const current = prefetched?.current ?? this.requireCurrentLocalTrack(track)
    const fingerprint = prefetched?.fingerprint ?? fingerprintFor(current)
    pendingDecodeContext = {
      path: current.path,
      fileSize: fingerprint.fileSize,
      fileMtimeMs: fingerprint.fileMtimeMs,
      knownDurationSec: this.knownDurationFor(current),
    }
    let normalized: PlaybackTableBarsResult
    try {
      normalized = await decodeTableBars(current.path)
    } finally {
      if (pendingDecodeContext?.path === current.path) pendingDecodeContext = null
    }
    const stats = getRepos().playbackAnalysis.saveTableBars(current, fingerprint, normalized, [current.id, this.currentTrackId()])
    this.onCacheStatsChanged?.(stats)
    return normalized
  }

  private resolveTrack(path: string, trackId?: number | null, knownTrack?: DbTrack | null): DbTrack | null {
    if (knownTrack) {
      if (knownTrack.path !== path || (trackId != null && knownTrack.id !== trackId)) {
        throw new Error('playback analysis path does not match the track record')
      }
      return knownTrack
    }
    const repos = getRepos()
    if (trackId != null) {
      const byId = repos.tracks.getById(trackId)
      if (!byId || byId.path !== path) {
        throw new Error('playback analysis path does not match the track record')
      }
      return byId
    }
    return repos.tracks.getByPath(path) ?? null
  }

  private requireCurrentLocalTrack(expected: DbTrack, skipRefetch = false): DbTrack {
    const repos = getRepos()
    const current = skipRefetch ? expected : repos.tracks.getById(expected.id)
    if (!current || current.folder_id !== expected.folder_id) {
      throw new Error('Playback analysis track changed while the request was queued')
    }
    requireFilesystemPlaybackAnalysisPath(current.path, current.provider)
    requireLocalLibraryTrackPath({
      track: current,
      folder: repos.folders.getById(current.folder_id),
      expectedPath: expected.path,
      label: 'Playback analysis track',
    })
    return current
  }

  private currentTrackId(): number | null {
    const path = getAudioEngine().getCurrentPath()
    if (!path) return null
    return getRepos().tracks.getByPath(path)?.id ?? null
  }
}

export function getPlaybackAnalysisService(): PlaybackAnalysisService {
  if (!service) service = new PlaybackAnalysisService()
  return service
}
