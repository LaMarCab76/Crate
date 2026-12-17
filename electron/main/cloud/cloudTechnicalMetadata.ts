import { parseBuffer } from 'music-metadata'

export const CLOUD_METADATA_INITIAL_PREFIX_BYTES = 256 * 1024
export const CLOUD_METADATA_PREFIX_BYTES = 2 * 1024 * 1024
export const CLOUD_METADATA_ENRICH_CONCURRENCY = 4
export const CLOUD_METADATA_UPDATE_BATCH_SIZE = 16

export interface CloudTechnicalTrack {
  id: number
  filename: string
  provider: string
  drive_id: string | null
  item_id: string | null
  etag: string | null
  quickxor_hash: string | null
  codec: string | null
  bitrate: number | null
  sample_rate: number | null
  bit_depth: number | null
  channels: number | null
  duration: number
  file_size: number | null
}

export interface ParsedTechnicalMetadata {
  codec: unknown
  codecProfile: unknown
  bitrate: unknown
  sampleRate: unknown
  bitDepth: unknown
  channels: unknown
  duration: unknown
  completeFile: boolean
}

export interface CloudTechnicalMetadataPatch {
  codec?: string
  bitrate?: number
  sampleRate?: number
  bitDepth?: number
  channels?: number
  duration?: number
}

export interface CloudTechnicalMetadataUpdate {
  track: CloudTechnicalTrack
  patch: CloudTechnicalMetadataPatch
  fetchedEtag: string | null | undefined
}

function finiteInRange(value: unknown, minimum: number, maximum: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum
    ? value
    : undefined
}

function integerInRange(value: unknown, minimum: number, maximum: number): number | undefined {
  const valid = finiteInRange(value, minimum, maximum)
  return valid !== undefined && Number.isInteger(valid) ? valid : undefined
}

export async function readTechnicalMetadataFromPrefix(
  buffer: Uint8Array,
  options: { filename: string; fileSize: number | null },
): Promise<ParsedTechnicalMetadata> {
  const metadata = await parseBuffer(
    buffer,
    { path: options.filename, size: options.fileSize ?? undefined },
    { skipCovers: true, skipPostHeaders: false, includeChapters: false },
  )
  return {
    codec: metadata.format.codec,
    codecProfile: metadata.format.codecProfile,
    bitrate: metadata.format.bitrate,
    sampleRate: metadata.format.sampleRate,
    bitDepth: metadata.format.bitsPerSample,
    channels: metadata.format.numberOfChannels,
    duration: metadata.format.duration,
    completeFile: options.fileSize != null && options.fileSize === buffer.byteLength,
  }
}

/** Returns only confidently parsed values for fields the cloud index does not
 * already know. A truncated prefix must never replace reliable Graph metadata. */
export function confidentTechnicalPatch(
  current: Pick<CloudTechnicalTrack,
    'codec' | 'bitrate' | 'sample_rate' | 'bit_depth' | 'channels' | 'duration'>,
  parsed: ParsedTechnicalMetadata,
): CloudTechnicalMetadataPatch {
  const patch: CloudTechnicalMetadataPatch = {}
  if (current.codec == null && typeof parsed.codec === 'string') {
    const rawCodec = parsed.codec.trim()
    const normalizedCodec = /^mpeg\s+(?:1|2(?:\.5)?)\s+layer\s+3$/i.test(rawCodec) ? 'MP3' : rawCodec
    if (normalizedCodec && normalizedCodec.length <= 100 && normalizedCodec.toLowerCase() !== 'unknown') {
      patch.codec = normalizedCodec
    }
  }

  if (parsed.completeFile || parsed.codecProfile === 'CBR') {
    const bitrate = finiteInRange(parsed.bitrate, 1_000, 100_000_000)
    if (bitrate !== undefined) patch.bitrate = Math.round(bitrate)
  }
  if (current.sample_rate == null) {
    const sampleRate = integerInRange(parsed.sampleRate, 1_000, 768_000)
    if (sampleRate !== undefined) patch.sampleRate = sampleRate
  }
  if (current.bit_depth == null) {
    const bitDepth = integerInRange(parsed.bitDepth, 1, 64)
    if (bitDepth !== undefined) patch.bitDepth = bitDepth
  }
  if (current.channels == null) {
    const channels = integerInRange(parsed.channels, 1, 64)
    if (channels !== undefined) patch.channels = channels
  }

  if (parsed.completeFile && !(Number.isFinite(current.duration) && current.duration > 0)) {
    const duration = finiteInRange(parsed.duration, 0.001, 7 * 24 * 60 * 60)
    if (duration !== undefined) patch.duration = duration
  }
  return patch
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function needsLargerPrefix(
  track: CloudTechnicalTrack,
  patch: CloudTechnicalMetadataPatch | null,
  fetchedBytes: number,
  totalFileSize: number | null,
  initialPrefixBytes: number,
  maxPrefixBytes: number,
): boolean {
  if (maxPrefixBytes <= initialPrefixBytes) return false
  if (fetchedBytes < initialPrefixBytes) return false
  if (totalFileSize != null && fetchedBytes >= totalFileSize) return false
  if (patch === null) return true
  return (
    (track.codec == null && patch.codec === undefined) ||
    (track.sample_rate == null && patch.sampleRate === undefined) ||
    (track.channels == null && patch.channels === undefined)
  )
}

export async function enrichCloudTechnicalTracks(
  tracks: readonly CloudTechnicalTrack[],
  deps: {
    fetchPrefix: (
      driveId: string,
      itemId: string,
      maxBytes: number,
      signal: AbortSignal,
    ) => Promise<{ buffer: Buffer; size?: number; etag?: string | null }>
    update?: (
      track: CloudTechnicalTrack,
      patch: CloudTechnicalMetadataPatch,
      fetchedEtag: string | null | undefined,
    ) => boolean | void | Promise<boolean | void>
    updateBatch?: (
      updates: readonly CloudTechnicalMetadataUpdate[],
    ) => number | Promise<number>
    parse?: typeof readTechnicalMetadataFromPrefix
    onTrackError?: (track: CloudTechnicalTrack, error: unknown) => void
    yield?: () => Promise<void>
    concurrency?: number
    initialPrefixBytes?: number
    maxPrefixBytes?: number
    batchSize?: number
  },
  signal: AbortSignal,
): Promise<number> {
  signal.throwIfAborted()
  const eligible = tracks.filter(
    track => track.provider === 'onedrive' && Boolean(track.drive_id) && Boolean(track.item_id),
  )
  if (eligible.length === 0) return 0

  const parse = deps.parse ?? readTechnicalMetadataFromPrefix
  const yieldToLoop = deps.yield ?? (() => new Promise<void>(resolve => setImmediate(resolve)))
  const concurrency = Math.max(
    1,
    Math.min(eligible.length, Math.floor(deps.concurrency ?? CLOUD_METADATA_ENRICH_CONCURRENCY)),
  )
  const maxPrefixBytes = Math.max(1, Math.floor(deps.maxPrefixBytes ?? CLOUD_METADATA_PREFIX_BYTES))
  const initialPrefixBytes = Math.max(
    1,
    Math.min(maxPrefixBytes, Math.floor(deps.initialPrefixBytes ?? CLOUD_METADATA_INITIAL_PREFIX_BYTES)),
  )
  const batchSize = Math.max(1, Math.floor(deps.batchSize ?? CLOUD_METADATA_UPDATE_BATCH_SIZE))

  let enriched = 0
  let nextIndex = 0
  let abortError: unknown = null
  const pendingUpdates: CloudTechnicalMetadataUpdate[] = []
  let flushChain: Promise<void> = Promise.resolve()

  const flushPendingUpdates = (): Promise<void> => {
    if (!deps.updateBatch || pendingUpdates.length === 0) return flushChain
    const batch = pendingUpdates.splice(0, pendingUpdates.length)
    flushChain = flushChain.then(async () => {
      if (signal.aborted || abortError !== null) return
      enriched += await deps.updateBatch!(batch)
    })
    return flushChain
  }

  const processTrack = async (track: CloudTechnicalTrack): Promise<void> => {
    signal.throwIfAborted()
    const driveId = track.drive_id!
    const itemId = track.item_id!

    let fetched = await deps.fetchPrefix(driveId, itemId, initialPrefixBytes, signal)
    signal.throwIfAborted()
    if (fetched.etag !== undefined && fetched.etag !== track.etag) return

    let patch: CloudTechnicalMetadataPatch | null = null
    let parseError: unknown = null
    try {
      const parsed = await parse(fetched.buffer, {
        filename: track.filename,
        fileSize: fetched.size ?? track.file_size,
      })
      signal.throwIfAborted()
      patch = confidentTechnicalPatch(track, parsed)
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error
      parseError = error
    }

    if (
      needsLargerPrefix(
        track,
        patch,
        fetched.buffer.byteLength,
        fetched.size ?? track.file_size,
        initialPrefixBytes,
        maxPrefixBytes,
      )
    ) {
      signal.throwIfAborted()
      const fallbackFetched = await deps.fetchPrefix(driveId, itemId, maxPrefixBytes, signal)
      signal.throwIfAborted()
      if (fallbackFetched.etag !== undefined && fallbackFetched.etag !== track.etag) return
      const fallbackParsed = await parse(fallbackFetched.buffer, {
        filename: track.filename,
        fileSize: fallbackFetched.size ?? track.file_size,
      })
      signal.throwIfAborted()
      fetched = fallbackFetched
      patch = confidentTechnicalPatch(track, fallbackParsed)
      parseError = null
    }

    if (parseError !== null || patch === null) {
      throw parseError ?? new Error('Unable to parse technical metadata')
    }

    signal.throwIfAborted()
    if (deps.updateBatch) {
      pendingUpdates.push({ track, patch, fetchedEtag: fetched.etag })
      if (pendingUpdates.length >= batchSize) {
        await flushPendingUpdates()
      }
    } else if (deps.update) {
      const changed = await deps.update(track, patch, fetched.etag)
      if (changed !== false) enriched += 1
    }
  }

  const worker = async (): Promise<void> => {
    while (abortError === null) {
      if (signal.aborted) {
        try {
          signal.throwIfAborted()
        } catch (error) {
          abortError ??= error
        }
        return
      }
      const index = nextIndex
      if (index >= eligible.length) return
      nextIndex += 1
      const track = eligible[index]
      try {
        await processTrack(track)
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          abortError ??= error
          return
        }
        deps.onTrackError?.(track, error)
      }
      await yieldToLoop()
    }
  }

  await Promise.allSettled(Array.from({ length: concurrency }, () => worker()))
  if (abortError !== null) throw abortError
  signal.throwIfAborted()
  await flushPendingUpdates()
  await flushChain
  return enriched
}
