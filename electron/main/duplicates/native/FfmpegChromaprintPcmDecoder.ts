import { CA_SAMPLE_S16, Decoder } from '../../audio/native/crateAudio.ts'
import type {
  ChromaprintDecodeResult,
  ChromaprintPcmDecoder,
  ChromaprintPcmSink,
} from './ChromaprintFingerprintProvider.ts'

const READ_SAMPLES = 64 * 1024
export const DEFAULT_MAX_CONCURRENT_DECODES = 3

class DecodeSemaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []
  private readonly maxConcurrent: number

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent))
  }

  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal)
    if (this.active < this.maxConcurrent) {
      this.active += 1
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = this.waiters.indexOf(grant)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(abortError())
        }
        const grant = () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        if (signal) {
          if (signal.aborted) {
            reject(abortError())
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        this.waiters.push(grant)
      })
    }
    try {
      return await operation()
    } finally {
      const next = this.waiters.shift()
      if (next) next()
      else this.active -= 1
    }
  }
}

const sharedDecodeSemaphore = new DecodeSemaphore(DEFAULT_MAX_CONCURRENT_DECODES)

function abortError(): Error {
  const error = new Error('Duplicate PCM decode cancelled.')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

export interface FfmpegChromaprintPcmDecoderOptions {
  maxConcurrent?: number
}

/**
 * Bounded-concurrency, bounded-memory FFmpeg decoder that produces signed
 * 16-bit PCM at the file's own rate (DSD at 88.2 kHz). Both reads and
 * Chromaprint feeds run on worker threads, so fingerprinting never blocks the
 * main process.
 */
export class FfmpegChromaprintPcmDecoder implements ChromaprintPcmDecoder {
  private readonly semaphore: DecodeSemaphore

  constructor(options: FfmpegChromaprintPcmDecoderOptions = {}) {
    this.semaphore = options.maxConcurrent != null
      ? new DecodeSemaphore(options.maxConcurrent)
      : sharedDecodeSemaphore
  }

  decode(localPath: string, sink: ChromaprintPcmSink, signal?: AbortSignal): Promise<ChromaprintDecodeResult> {
    return this.semaphore.run(() => this.decodeNow(localPath, sink, signal), signal)
  }

  private async decodeNow(
    localPath: string,
    sink: ChromaprintPcmSink,
    signal?: AbortSignal,
  ): Promise<ChromaprintDecodeResult> {
    throwIfAborted(signal)
    const decoder = await Decoder.openFileAsync(localPath, { sampleFormat: CA_SAMPLE_S16 })
    try {
      const { sampleRate, channels } = decoder.info
      if (
        !Number.isInteger(sampleRate)
        || sampleRate <= 0
        || !Number.isInteger(channels)
        || channels < 1
        || channels > 32
      ) {
        throw new Error(`Invalid fingerprint PCM format (${sampleRate} Hz, ${channels} channels).`)
      }
      const outputChannels: 1 | 2 = channels === 1 ? 1 : channels === 2 ? 2 : 1
      sink.start({ sampleRate, channels: outputChannels })
      // Keep each request on a complete interleaved frame while retaining a
      // fixed upper bound even for multichannel files.
      const maxFrames = Math.floor(READ_SAMPLES / channels)
      const buffer = new Int16Array(maxFrames * channels)
      // Reuse a single mono downmix buffer across chunks when folding >2 channels.
      const monoScratch = outputChannels !== channels ? new Int16Array(maxFrames) : null
      let totalSamples = 0
      for (;;) {
        throwIfAborted(signal)
        const frames = await decoder.readAsync(buffer)
        if (frames === 0) break
        if (frames > maxFrames) {
          throw new Error(`Decoder returned ${frames} frames, exceeding buffer capacity ${maxFrames}.`)
        }
        const count = frames * channels
        if (monoScratch) {
          for (let frame = 0; frame < frames; frame += 1) {
            let sum = 0
            const start = frame * channels
            for (let channel = 0; channel < channels; channel += 1) sum += buffer[start + channel]
            monoScratch[frame] = Math.trunc(sum / channels)
          }
          await sink.write(monoScratch.subarray(0, frames))
          totalSamples += frames
        } else {
          await sink.write(buffer.subarray(0, count))
          totalSamples += count
        }
      }
      // Reading the full decode stream is authoritative; container durations
      // can be estimates.
      return { durationSeconds: totalSamples / (sampleRate * outputChannels) }
    } finally {
      decoder.close()
    }
  }
}
