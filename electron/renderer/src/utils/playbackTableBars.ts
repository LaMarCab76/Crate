import { useEffect, useState } from 'react'
import type { PlaybackTableBarsResult } from '@shared/types/ipc-contract'
import type { Track } from '@shared/types/library'

export const PLAYBACK_TABLE_BARS_CACHE_LIMIT = 32

const memory = new Map<string, PlaybackTableBarsResult>()
const inflight = new Map<string, Promise<PlaybackTableBarsResult | null>>()

function readMemory(key: string): PlaybackTableBarsResult | undefined {
  const value = memory.get(key)
  if (value === undefined) return undefined
  // Refresh LRU recency so active tracks stay resident.
  memory.delete(key)
  memory.set(key, value)
  return value
}

function writeMemory(key: string, value: PlaybackTableBarsResult): void {
  if (memory.has(key)) memory.delete(key)
  memory.set(key, value)
  while (memory.size > PLAYBACK_TABLE_BARS_CACHE_LIMIT) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

function analysisKey(track: Track): string {
  return `${track.dbId ?? track.path ?? track.id}:table-bars`
}

function trackPath(track: Track | null | undefined): string | null {
  return track?.path && track.path.trim().length > 0 ? track.path : null
}

function librarySource(track: Track | null | undefined) {
  if (!track || track.provider === 'onedrive') return null
  return track.dbId != null ? { kind: 'library' as const, trackId: track.dbId } : null
}

export function clearPlaybackTableBarsMemoryCache(): void {
  memory.clear()
  inflight.clear()
}

export function isQuantizedTableBars(
  analysis: Pick<PlaybackTableBarsResult, 'values' | 'quantized'>,
): boolean {
  return analysis.quantized === true || analysis.values instanceof Uint8Array
}

export function readTableBarValue(
  values: PlaybackTableBarsResult['values'],
  index: number,
  quantized = values instanceof Uint8Array,
): number {
  const raw = values[index]
  if (raw === undefined) return 0
  return quantized ? raw / 255 : raw
}

export function warmPlaybackTableBars(
  track: Track | null | undefined,
): Promise<PlaybackTableBarsResult | null> {
  const path = trackPath(track)
  const source = librarySource(track)
  if (!track || !path || !source || typeof window === 'undefined' || !window.api?.audio) {
    return Promise.resolve(null)
  }

  const key = analysisKey(track)
  const cached = readMemory(key)
  if (cached) return Promise.resolve(cached)

  const existing = inflight.get(key)
  if (existing) return existing

  const request = window.api.audio.ensureTableBars(source)
    .then(result => {
      writeMemory(key, result)
      return result
    })
    .catch(() => null)
    .finally(() => inflight.delete(key))

  inflight.set(key, request)
  return request
}

export function usePlaybackTableBars(
  track: Track | null | undefined,
): PlaybackTableBarsResult | null {
  const [analysis, setAnalysis] = useState<PlaybackTableBarsResult | null>(() => (
    track ? (readMemory(analysisKey(track)) ?? null) : null
  ))
  const path = trackPath(track)
  const dbId = track?.dbId ?? null
  const provider = track?.provider ?? null
  const source = librarySource(track)
  const trackId = track?.id ?? null

  useEffect(() => {
    if (!track || !path || !source || typeof window === 'undefined' || !window.api?.audio) {
      setAnalysis(null)
      return
    }

    const key = analysisKey(track)
    const inMemory = readMemory(key)
    if (inMemory) {
      setAnalysis(inMemory)
      return
    }

    let cancelled = false
    setAnalysis(null)

    // ensureTableBars checks the persistent SQLite cache in main first before
    // decoding, avoiding a redundant getCached -> ensure two-IPC round-trip.
    void warmPlaybackTableBars(track).then(result => {
      if (!cancelled && result) setAnalysis(result)
    })

    return () => {
      cancelled = true
    }
  }, [track, trackId, path, dbId, provider, source?.trackId])

  return analysis
}
