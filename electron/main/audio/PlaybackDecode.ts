// Offline decodes behind the playback analysis: the waveform envelope (plus a
// crest-factor loudness estimate) and the table-bars spectrum. Every read runs
// on a koffi worker thread, so long files never stall the main process.
//
// The algorithms intentionally reproduce what AudioEngine computed with BASS;
// native/crate-audio/tests/golden/analysis-*.json holds those reference values.

import { CA_FFT_BINS, CA_FFT_SIZE, Decoder, Spectrum } from './native/crateAudio.ts'
import { FFT_BINS_OUT, toDisplayBins } from './spectrumBins.ts'

const WAVEFORM_READ_FLOATS = 65536
const TABLE_BARS_FPS = 60
const TABLE_BARS_BANDS = 5
const TABLE_BARS_DISPLAY_GAIN = 2.8
const TABLE_BARS_READ_FRAMES = 16384
const TABLE_BARS_YIELD_BUDGET_MS = 8
const TABLE_BARS_YIELD_CHECK_MASK = 31

const TABLE_BARS_BAND_RANGES: ReadonlyArray<{ from: number; to: number; len: number }> = Array.from(
  { length: TABLE_BARS_BANDS },
  (_, b) => {
    const from = Math.floor((b * FFT_BINS_OUT) / TABLE_BARS_BANDS)
    const to = Math.max(from + 1, Math.floor(((b + 1) * FFT_BINS_OUT) / TABLE_BARS_BANDS))
    return { from, to, len: to - from }
  },
)

export interface DecodeAnalysisOptions {
  knownDurationSec?: number | null
}

export interface WaveformAnalysis {
  peaks: Float32Array
  drApprox: number
  peakDb: number
  buckets: number
}

export interface TableBarsAnalysis {
  fps: 60
  bands: 5
  frames: number
  durationSec: number
  complete: true
  values: Float32Array
}

function totalFramesOf(decoder: Decoder, options?: DecodeAnalysisOptions): number {
  const { frames, duration, sampleRate, isLossless } = decoder.info
  const knownSec = options?.knownDurationSec
  if (
    !isLossless &&
    typeof knownSec === 'number' &&
    Number.isFinite(knownSec) &&
    knownSec > 0 &&
    (duration <= 0 || Math.abs(duration - knownSec) > 0.5)
  ) {
    return Math.max(1, Math.round(knownSec * sampleRate))
  }
  if (frames > 0) return frames
  return Math.max(1, Math.round(Math.max(0, duration) * sampleRate))
}

function hasKnownDuration(options?: DecodeAnalysisOptions): boolean {
  const sec = options?.knownDurationSec
  return typeof sec === 'number' && Number.isFinite(sec) && sec > 0
}

/** Max-abs envelope in `buckets` buckets, true peak and a crest-factor DR estimate. */
export async function decodeWaveformAnalysis(
  path: string,
  buckets: number,
  options?: DecodeAnalysisOptions,
): Promise<WaveformAnalysis> {
  const decoder = await Decoder.openFileAsync(path, { exactDuration: !hasKnownDuration(options) })
  try {
    const chans = Math.max(1, decoder.info.channels)
    const framesPerBucket = Math.max(1, Math.floor(totalFramesOf(decoder, options) / buckets))
    const lastBucket = buckets - 1
    const peaks = new Float32Array(buckets)
    const buffer = new Float32Array(Math.floor(WAVEFORM_READ_FLOATS / chans) * chans)
    let bucketIndex = 0
    let bucketRemaining = framesPerBucket
    let bucketPeak = 0
    let globalPeak = 0
    let sumSq = 0
    let sampleCount = 0

    for (;;) {
      const frames = await decoder.readAsync(buffer)
      if (frames === 0) break
      const floats = frames * chans
      sampleCount += floats

      if (chans === 2) {
        for (let i = 0; i < floats; i += 2) {
          const s0 = buffer[i]
          const s1 = buffer[i + 1]
          sumSq += s0 * s0
          sumSq += s1 * s1
          const a0 = s0 < 0 ? -s0 : s0
          const a1 = s1 < 0 ? -s1 : s1
          const frameMax = a0 > a1 ? a0 : a1
          if (frameMax > bucketPeak) bucketPeak = frameMax
          if (--bucketRemaining === 0) {
            if (bucketIndex < lastBucket) {
              peaks[bucketIndex] = bucketPeak
              if (bucketPeak > globalPeak) globalPeak = bucketPeak
              bucketIndex++
              bucketRemaining = framesPerBucket
              bucketPeak = 0
            } else {
              bucketRemaining = 0x3fffffff
            }
          }
        }
      } else if (chans === 1) {
        for (let i = 0; i < floats; i++) {
          const s = buffer[i]
          sumSq += s * s
          const a = s < 0 ? -s : s
          if (a > bucketPeak) bucketPeak = a
          if (--bucketRemaining === 0) {
            if (bucketIndex < lastBucket) {
              peaks[bucketIndex] = bucketPeak
              if (bucketPeak > globalPeak) globalPeak = bucketPeak
              bucketIndex++
              bucketRemaining = framesPerBucket
              bucketPeak = 0
            } else {
              bucketRemaining = 0x3fffffff
            }
          }
        }
      } else {
        for (let i = 0; i < floats; i += chans) {
          let frameMax = 0
          for (let c = 0; c < chans; c++) {
            const s = buffer[i + c]
            const a = s < 0 ? -s : s
            if (a > frameMax) frameMax = a
            sumSq += s * s
          }
          if (frameMax > bucketPeak) bucketPeak = frameMax
          if (--bucketRemaining === 0) {
            if (bucketIndex < lastBucket) {
              peaks[bucketIndex] = bucketPeak
              if (bucketPeak > globalPeak) globalPeak = bucketPeak
              bucketIndex++
              bucketRemaining = framesPerBucket
              bucketPeak = 0
            } else {
              bucketRemaining = 0x3fffffff
            }
          }
        }
      }
    }

    if (bucketPeak > peaks[bucketIndex]) peaks[bucketIndex] = bucketPeak
    if (bucketPeak > globalPeak) globalPeak = bucketPeak

    const rms = Math.sqrt(sumSq / Math.max(1, sampleCount))
    return {
      peaks,
      drApprox: 20 * Math.log10(Math.max(1e-6, globalPeak) / Math.max(1e-6, rms)),
      peakDb: 20 * Math.log10(Math.max(1e-6, globalPeak)),
      buckets,
    }
  } finally {
    decoder.close()
  }
}

/**
 * Five-band spectrum at 60 fps for the table-bars visual. Each frame is the
 * FFT2048 of the 2048 samples starting at frame/60 seconds (mono mix), which
 * is what BASS produced after seeking a decode stream to that position; near
 * the end only the remaining samples are windowed. The file is decoded once,
 * front to back, instead of seeking per frame.
 */
export async function decodeTableBarsAnalysis(
  path: string,
  options?: DecodeAnalysisOptions,
): Promise<TableBarsAnalysis> {
  const decoder = await Decoder.openFileAsync(path, { exactDuration: !hasKnownDuration(options) })
  const spectrum = new Spectrum()
  try {
    const rate = decoder.info.sampleRate
    const chans = Math.max(1, decoder.info.channels)
    const totalFrames = totalFramesOf(decoder, options)
    const durationSec = totalFrames / rate
    const frames = Math.max(1, Math.ceil(durationSec * TABLE_BARS_FPS))
    const values = new Float32Array(frames * TABLE_BARS_BANDS)

    let mono = new Float32Array(TABLE_BARS_READ_FRAMES * 4)
    let monoBytes = Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength)
    let monoStart = 0    // absolute frame index of mono[0]
    let monoLength = 0
    let ended = false
    const chunk = new Float32Array(TABLE_BARS_READ_FRAMES * chans)
    const chunkBytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)

    const ensureDecoded = async (endFrame: number): Promise<void> => {
      while (!ended && monoStart + monoLength < endFrame) {
        const n = await decoder.readAsync(chunk)
        if (n === 0) {
          ended = true
          break
        }
        if (monoLength + n > mono.length) {
          const grown = new Float32Array(Math.max(mono.length * 2, monoLength + n))
          const grownBytes = Buffer.from(grown.buffer, grown.byteOffset, grown.byteLength)
          monoBytes.copy(grownBytes, 0, 0, monoLength * 4)
          mono = grown
          monoBytes = grownBytes
        }
        if (chans === 1) {
          chunkBytes.copy(monoBytes, monoLength * 4, 0, n * 4)
        } else if (chans === 2) {
          for (let i = 0, j = 0; i < n; i++, j += 2) {
            mono[monoLength + i] = (chunk[j] + chunk[j + 1]) * 0.5
          }
        } else {
          const inv = 1 / chans
          for (let i = 0, j = 0; i < n; i++, j += chans) {
            let sum = 0
            for (let c = 0; c < chans; c++) sum += chunk[j + c]
            mono[monoLength + i] = sum * inv
          }
        }
        monoLength += n
      }
    }

    const window = new Float32Array(CA_FFT_SIZE)
    const windowBytes = Buffer.from(window.buffer, window.byteOffset, window.byteLength)
    const raw = new Float32Array(CA_FFT_BINS)
    const bins = new Float32Array(FFT_BINS_OUT)
    // BASS positioned by bytes of 32-bit float frames; keep its rounding so
    // every frame starts on exactly the same sample.
    const frameBytes = chans * 4
    const bytesPerSecond = rate * frameBytes
    let sliceStart = performance.now()
    for (let frame = 0; frame < frames; frame++) {
      if (
        (frame & TABLE_BARS_YIELD_CHECK_MASK) === 0 &&
        frame > 0 &&
        performance.now() - sliceStart >= TABLE_BARS_YIELD_BUDGET_MS
      ) {
        await new Promise<void>(resolve => setImmediate(resolve))
        sliceStart = performance.now()
      }

      const seconds = Math.min(durationSec, frame / TABLE_BARS_FPS)
      const start = Math.floor(Math.floor(seconds * bytesPerSecond) / frameBytes)
      const endFrame = start + CA_FFT_SIZE
      if (!ended && monoStart + monoLength < endFrame) {
        await ensureDecoded(endFrame)
        sliceStart = performance.now()
      }

      // Drop samples no later frame can reach.
      if (start - monoStart > TABLE_BARS_READ_FRAMES * 2) {
        const drop = start - monoStart
        mono.copyWithin(0, drop, monoLength)
        monoLength -= drop
        monoStart += drop
      }
      const offset = start - monoStart
      const available = Math.min(CA_FFT_SIZE, monoLength - offset)
      if (offset < 0 || available <= 0) continue

      monoBytes.copy(windowBytes, 0, offset * 4, (offset + available) * 4)
      spectrum.run(window, 1, raw, available)
      toDisplayBins(raw, bins)

      const base = frame * TABLE_BARS_BANDS
      for (let b = 0; b < TABLE_BARS_BANDS; b++) {
        const range = TABLE_BARS_BAND_RANGES[b]
        let sum = 0
        for (let i = range.from; i < range.to; i++) sum += bins[i]
        const band = Math.max(0, Math.min(1, sum / range.len))
        values[base + b] = Math.max(0, Math.min(1, Math.sqrt(band * TABLE_BARS_DISPLAY_GAIN)))
      }
    }

    return { fps: TABLE_BARS_FPS, bands: TABLE_BARS_BANDS, frames, durationSec, complete: true, values }
  } finally {
    spectrum.close()
    decoder.close()
  }
}
