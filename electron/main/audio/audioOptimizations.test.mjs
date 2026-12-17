import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const NATIVE_DIR = join(REPO_ROOT, 'native', 'libs')
const FIXTURES = join(REPO_ROOT, 'native', 'crate-audio', 'tests', 'fixtures')
const GOLDEN = join(REPO_ROOT, 'native', 'crate-audio', 'tests', 'golden')
const libraryName = process.platform === 'win32'
  ? 'crate_audio.dll'
  : process.platform === 'linux'
    ? 'libcrate_audio.so'
    : 'libcrate_audio.dylib'
const haveEngine = existsSync(join(NATIVE_DIR, libraryName))

process.env.CRATE_AUDIO_NATIVE_DIR ??= NATIVE_DIR

const {
  CA_EVENT_OUTPUT_CHANGED,
  CA_EVENT_TRACK_STARTED,
  CA_FFT_BINS,
  CA_FFT_SIZE,
  CA_INIT_NULL_BACKEND,
  CA_PLAYER_PAUSED,
  CA_PLAYER_PLAYING,
  CA_PLAYER_STOPPED,
  Decoder,
  NativePlayer,
  Spectrum,
  closeOutput,
  initEngine,
  openOutput,
  pollEvents,
  shutdownEngine,
} = await import('./native/crateAudio.ts')
const { decodeTableBarsAnalysis, decodeWaveformAnalysis } = await import('./PlaybackDecode.ts')
const { PLAYBACK_ANALYSIS_VERSION, PlaybackAnalysisRepo } = await import('../db/repositories/PlaybackAnalysisRepo.ts')

test('Decoder.openMemoryAsync decodes identically to openMemory and retains buffer', { skip: !haveEngine && 'crate-audio is not built' }, async () => {
  const fixturePath = join(FIXTURES, 'flac-44100-16-stereo.flac')
  const buffer = readFileSync(fixturePath)

  const syncDec = Decoder.openMemory(buffer, fixturePath, { exactDuration: true })
  const asyncDec = await Decoder.openMemoryAsync(buffer, fixturePath, { exactDuration: true })
  try {
    assert.equal(asyncDec.memoryBuffer, buffer)
    assert.deepEqual(asyncDec.info, syncDec.info)

    const chans = syncDec.info.channels
    const syncOut = new Float32Array(2048 * chans)
    const asyncOut = new Float32Array(2048 * chans)
    const syncFrames = syncDec.read(syncOut)
    const asyncFrames = await asyncDec.readAsync(asyncOut)
    assert.equal(asyncFrames, syncFrames)
    assert.ok(asyncFrames > 0)
    for (let i = 0; i < asyncFrames * chans; i++) {
      assert.equal(asyncOut[i], syncOut[i])
    }
  } finally {
    syncDec.close()
    asyncDec.close()
  }

  await assert.rejects(
    () => Decoder.openMemoryAsync(Buffer.alloc(0), 'empty.flac'),
    /Cannot decode empty\.flac/,
  )
  await assert.rejects(
    () => Decoder.openMemoryAsync(Buffer.from('not audio data'), 'bad.flac'),
    /Cannot decode bad\.flac/,
  )
})

test('Spectrum.run with explicit frameCount matches subarray bit-for-bit', { skip: !haveEngine && 'crate-audio is not built' }, () => {
  const spectrum = new Spectrum()
  try {
    const window = new Float32Array(CA_FFT_SIZE)
    for (let i = 0; i < CA_FFT_SIZE; i++) {
      window[i] = Math.sin((2 * Math.PI * 440 * i) / 44100) * 0.5
    }
    const outDirect = new Float32Array(CA_FFT_BINS)
    const outSubarray = new Float32Array(CA_FFT_BINS)

    for (const count of [CA_FFT_SIZE, 731, 64]) {
      spectrum.run(window, 1, outDirect, count)
      spectrum.run(window.subarray(0, count), 1, outSubarray)
      for (let i = 0; i < CA_FFT_BINS; i++) {
        assert.equal(outDirect[i], outSubarray[i], `bin ${i} differs for frameCount=${count}`)
      }
    }
  } finally {
    spectrum.close()
  }
})

test('batched pollEvents, reusable NativePlayer.setEq buffers, and reused statusRaw work on null backend', { skip: !haveEngine && 'crate-audio is not built' }, async () => {
  initEngine(CA_INIT_NULL_BACKEND)
  let player = null
  let dec1 = null
  let dec2 = null
  try {
    await openOutput(null, { exclusive: false, bitPerfect: true })
    // Drain any initial output-open events; subsequent idle polls must return empty.
    pollEvents()
    const idle = pollEvents()
    assert.equal(idle.length, 0)

    player = new NativePlayer(true)
    const freqs = Float32Array.from([32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000])
    const gains = Float32Array.from([2, 1, 0, -1, 0, 1, 2, 1, 0, -2])
    player.setEq(true, freqs, gains, 0.7)
    player.setEq(true, Array.from(freqs), Array.from(gains), 0.7)
    player.setEq(false, freqs, gains, 0.7)

    const fixturePath = join(FIXTURES, 'pcm-22050-16-mono.wav')
    dec1 = await Decoder.openFileAsync(fixturePath, { exactDuration: true })
    dec2 = await Decoder.openFileAsync(fixturePath, { exactDuration: true })
    await player.setSource(dec1, 1.0, 501)
    await player.queueNext(dec2, 1.0, 502)

    const stoppedStatus = player.status()
    assert.equal(stoppedStatus.state, CA_PLAYER_STOPPED)
    assert.equal(stoppedStatus.serial, 501)

    player.play()
    const playingStatus = player.status()
    assert.equal(playingStatus.state, CA_PLAYER_PLAYING)
    assert.equal(playingStatus.serial, 501)

    const seen = []
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      for (const ev of pollEvents()) seen.push(ev)
      if (seen.some(e => e.type === CA_EVENT_TRACK_STARTED && e.serial === 501)) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    assert.ok(
      seen.some(e => e.type === CA_EVENT_TRACK_STARTED && e.playerId === player.id && e.serial === 501),
      `expected TRACK_STARTED for serial 501, got ${JSON.stringify(seen.map(e => ({ type: e.type, serial: e.serial })))}`,
    )
    assert.ok(
      seen.some(e => e.type === CA_EVENT_OUTPUT_CHANGED || e.type === CA_EVENT_TRACK_STARTED),
      'expected valid decoded event types',
    )

    player.pause()
    assert.equal(player.status().state, CA_PLAYER_PAUSED)
    player.detach()
  } finally {
    player?.destroy()
    dec1?.close()
    dec2?.close()
    closeOutput()
    shutdownEngine()
  }
})

test('PlaybackDecode with knownDurationSec keeps exact parity with BASS golden values', { skip: !haveEngine && 'crate-audio is not built' }, async () => {
  const fixture = 'flac-44100-16-stereo.flac'
  const golden = JSON.parse(readFileSync(join(GOLDEN, `analysis-${fixture}.json`), 'utf8'))
  const filePath = join(FIXTURES, fixture)

  const waveform = await decodeWaveformAnalysis(filePath, 1200, { knownDurationSec: golden.tableBars.durationSec })
  assert.equal(waveform.peaks.length, golden.waveform.peaks.length)
  let worstPeak = 0
  for (let i = 0; i < waveform.peaks.length; i++) {
    worstPeak = Math.max(worstPeak, Math.abs(waveform.peaks[i] - golden.waveform.peaks[i]))
  }
  assert.ok(worstPeak < 1e-6, `peak envelope differs by ${worstPeak}`)
  assert.ok(Math.abs(waveform.peakDb - golden.waveform.peakDb) < 1e-4)
  assert.ok(Math.abs(waveform.drApprox - golden.waveform.drApprox) < 1e-4)

  const bars = await decodeTableBarsAnalysis(filePath, { knownDurationSec: golden.tableBars.durationSec })
  assert.ok(bars.values instanceof Float32Array)
  assert.equal(bars.frames, golden.tableBars.frames)
  assert.ok(Math.abs(bars.durationSec - golden.tableBars.durationSec) < 1e-9)
  assert.equal(bars.values.length, golden.tableBars.values.length)
})

function createStubPlaybackAnalysisDb() {
  const analysisRows = new Map()
  const tableBarsRows = new Map()
  const settings = new Map()

  const prepare = sql => {
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.startsWith('SELECT * FROM playback_analysis_cache WHERE track_id = ?')) {
      return { get: trackId => analysisRows.get(trackId) }
    }
    if (normalized.startsWith('SELECT * FROM playback_table_bars_cache WHERE track_id = ?')) {
      return { get: trackId => tableBarsRows.get(trackId) }
    }
    if (normalized.startsWith('UPDATE playback_analysis_cache SET last_accessed_at')) {
      return {
        run: (ts, trackId) => {
          const row = analysisRows.get(trackId)
          if (row) row.last_accessed_at = ts
          return { changes: row ? 1 : 0 }
        },
      }
    }
    if (normalized.startsWith('UPDATE playback_table_bars_cache SET last_accessed_at')) {
      return {
        run: (ts, trackId) => {
          const row = tableBarsRows.get(trackId)
          if (row) row.last_accessed_at = ts
          return { changes: row ? 1 : 0 }
        },
      }
    }
    if (normalized.startsWith('DELETE FROM playback_analysis_cache WHERE track_id = ?')) {
      return { run: trackId => ({ changes: analysisRows.delete(trackId) ? 1 : 0 }) }
    }
    if (normalized.startsWith('DELETE FROM playback_table_bars_cache WHERE track_id = ?')) {
      return { run: trackId => ({ changes: tableBarsRows.delete(trackId) ? 1 : 0 }) }
    }
    if (normalized.startsWith('DELETE FROM playback_analysis_cache')) {
      return { run: () => { const c = analysisRows.size; analysisRows.clear(); return { changes: c } } }
    }
    if (normalized.startsWith('DELETE FROM playback_table_bars_cache')) {
      return { run: () => { const c = tableBarsRows.size; tableBarsRows.clear(); return { changes: c } } }
    }
    if (normalized.startsWith('INSERT INTO playback_analysis_cache')) {
      return {
        run: p => {
          analysisRows.set(p.trackId, {
            track_id: p.trackId,
            analysis_version: p.analysisVersion,
            track_path: p.trackPath,
            file_size: p.fileSize,
            file_mtime_ms: p.fileMtimeMs,
            track_date_modified: p.trackDateModified,
            waveform_buckets: p.waveformBuckets,
            spectrum_bins: p.spectrumBins,
            spectrum_frames: p.spectrumFrames,
            waveform_peaks: p.waveformPeaks,
            spectrum_preview: p.spectrumPreview,
            dr_approx: p.drApprox,
            peak_db: p.peakDb,
            byte_size: p.byteSize,
            created_at: p.createdAt,
            last_accessed_at: p.lastAccessedAt,
          })
          return { changes: 1 }
        },
      }
    }
    if (normalized.startsWith('INSERT INTO playback_table_bars_cache')) {
      return {
        run: p => {
          tableBarsRows.set(p.trackId, {
            track_id: p.trackId,
            analysis_version: p.analysisVersion,
            track_path: p.trackPath,
            file_size: p.fileSize,
            file_mtime_ms: p.fileMtimeMs,
            track_date_modified: p.trackDateModified,
            fps: p.fps,
            bands: p.bands,
            frames: p.frames,
            duration_sec: p.durationSec,
            complete: p.complete,
            values_blob: p.valuesBlob,
            byte_size: p.byteSize,
            created_at: p.createdAt,
            last_accessed_at: p.lastAccessedAt,
          })
          return { changes: 1 }
        },
      }
    }
    if (normalized.includes('SUM(byte_size)')) {
      return {
        get: () => {
          let usedBytes = 0
          for (const row of analysisRows.values()) usedBytes += row.byte_size
          for (const row of tableBarsRows.values()) usedBytes += row.byte_size
          return { usedBytes, entries: analysisRows.size + tableBarsRows.size }
        },
      }
    }
    if (normalized.startsWith('SELECT value FROM playback_cache_settings')) {
      return { get: key => (settings.has(key) ? { value: settings.get(key) } : undefined) }
    }
    if (normalized.startsWith('INSERT INTO playback_cache_settings')) {
      return { run: (key, value) => { settings.set(key, value); return { changes: 1 } } }
    }
    return { get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }
  }

  return {
    prepare,
    transaction: fn => (...args) => fn(...args),
  }
}

test('PlaybackAnalysisRepo returns Float32Array peaks and quantized Uint8Array table bars directly', () => {
  const repo = new PlaybackAnalysisRepo(createStubPlaybackAnalysisDb())
  const track = { id: 42, path: '/music/test.flac' }
  const fingerprint = { fileSize: 123456, fileMtimeMs: 1700000000000, trackDateModified: '2026-01-01T00:00:00.000Z' }

  const inputPeaks = Float32Array.from([0, 0.25, 0.5, 0.75, 1])
  repo.save(track, fingerprint, {
    peaks: inputPeaks,
    drApprox: 11.5,
    peakDb: -0.4,
    buckets: inputPeaks.length,
    analysisVersion: PLAYBACK_ANALYSIS_VERSION,
    source: 'decoded',
  })

  const cachedWaveform = repo.getValid(track, inputPeaks.length, fingerprint)
  assert.ok(cachedWaveform)
  assert.ok(cachedWaveform.peaks instanceof Float32Array, 'cached waveform peaks should be Float32Array')
  assert.equal(cachedWaveform.peaks.length, inputPeaks.length)
  for (let i = 0; i < inputPeaks.length; i++) {
    assert.ok(Math.abs(cachedWaveform.peaks[i] - inputPeaks[i]) < 1e-4)
  }

  const floatBars = Float32Array.from([0, 0.2, 0.5, 0.8, 1.0, 0.1, 0.3, 0.6, 0.9, 0.4])
  repo.saveTableBars(track, fingerprint, {
    analysisVersion: PLAYBACK_ANALYSIS_VERSION,
    source: 'decoded',
    fps: 60,
    bands: 5,
    frames: 2,
    durationSec: 2 / 60,
    complete: true,
    values: floatBars,
  })

  const cachedBars = repo.getValidTableBars(track, fingerprint)
  assert.ok(cachedBars)
  assert.ok(cachedBars.values instanceof Uint8Array, 'cached table bars should be Uint8Array')
  assert.equal(Buffer.isBuffer(cachedBars.values), false, 'cached table bars should be a plain Uint8Array view')
  assert.equal(cachedBars.quantized, true)
  assert.equal(cachedBars.values.length, floatBars.length)
  for (let i = 0; i < floatBars.length; i++) {
    assert.equal(cachedBars.values[i], Math.round(floatBars[i] * 255))
  }

  // Re-saving an already-quantized Uint8Array must preserve byte values verbatim (no double-scaling).
  repo.saveTableBars(track, fingerprint, cachedBars)
  const resavedBars = repo.getValidTableBars(track, fingerprint)
  assert.ok(resavedBars?.values instanceof Uint8Array)
  assert.deepEqual(Array.from(resavedBars.values), Array.from(cachedBars.values))
})
