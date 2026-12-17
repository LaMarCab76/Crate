import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  clearPlaybackTableBarsMemoryCache,
  isQuantizedTableBars,
  PLAYBACK_TABLE_BARS_CACHE_LIMIT,
  readTableBarValue,
  warmPlaybackTableBars,
} from './playbackTableBars.ts'

function makeTrack(id, overrides = {}) {
  return {
    id: `t${id}`,
    dbId: id,
    path: `/music/track-${id}.flac`,
    provider: 'local',
    ...overrides,
  }
}

test('playbackTableBars caps memory cache with LRU eviction and deduplicates inflight IPC', async () => {
  const prevWindow = globalThis.window
  clearPlaybackTableBarsMemoryCache()
  const ensureCalls = []
  let getCachedCalls = 0
  globalThis.window = {
    api: {
      audio: {
        getCachedTableBars: async () => {
          getCachedCalls += 1
          return null
        },
        ensureTableBars: async source => {
          ensureCalls.push(source.trackId)
          return {
            fps: 60,
            bands: 5,
            frames: 1,
            durationSec: 120,
            complete: true,
            values: new Uint8Array([0, 64, 128, 191, 255]),
            quantized: true,
            analysisVersion: 2,
            source: 'cache',
          }
        },
      },
    },
  }
  try {
    // Fill to the exact LRU cap.
    for (let i = 1; i <= PLAYBACK_TABLE_BARS_CACHE_LIMIT; i++) {
      const res = await warmPlaybackTableBars(makeTrack(i))
      assert.ok(res)
    }
    assert.equal(ensureCalls.length, PLAYBACK_TABLE_BARS_CACHE_LIMIT)

    // Touch track 1 so track 2 becomes the least-recently-used entry.
    await warmPlaybackTableBars(makeTrack(1))
    assert.equal(ensureCalls.length, PLAYBACK_TABLE_BARS_CACHE_LIMIT, 'reading cached track 1 should not hit IPC')

    // Insert one more track beyond the cap -> evicts track 2, keeps track 1.
    await warmPlaybackTableBars(makeTrack(PLAYBACK_TABLE_BARS_CACHE_LIMIT + 1))
    assert.equal(ensureCalls.length, PLAYBACK_TABLE_BARS_CACHE_LIMIT + 1)

    await warmPlaybackTableBars(makeTrack(1))
    assert.equal(ensureCalls.length, PLAYBACK_TABLE_BARS_CACHE_LIMIT + 1, 'recently touched track 1 should remain cached')

    await warmPlaybackTableBars(makeTrack(2))
    assert.equal(ensureCalls.length, PLAYBACK_TABLE_BARS_CACHE_LIMIT + 2, 'evicted track 2 should require a fresh IPC')

    // Cloud tracks are skipped without invoking IPC.
    const cloudResult = await warmPlaybackTableBars(makeTrack(999, { provider: 'onedrive' }))
    assert.equal(cloudResult, null)
    assert.equal(ensureCalls.length, PLAYBACK_TABLE_BARS_CACHE_LIMIT + 2)
    assert.equal(getCachedCalls, 0)
  } finally {
    clearPlaybackTableBarsMemoryCache()
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('readTableBarValue decodes quantized Uint8Array (0..255) and passes float arrays through', () => {
  const u8 = new Uint8Array([0, 51, 128, 255])
  assert.equal(isQuantizedTableBars({ values: u8 }), true)
  assert.equal(readTableBarValue(u8, 0), 0)
  assert.ok(Math.abs(readTableBarValue(u8, 1) - 51 / 255) < 1e-9)
  assert.ok(Math.abs(readTableBarValue(u8, 2) - 128 / 255) < 1e-9)
  assert.equal(readTableBarValue(u8, 3), 1)
  assert.equal(readTableBarValue(u8, 99), 0)

  const f32 = new Float32Array([0, 0.25, 0.75, 1])
  assert.equal(isQuantizedTableBars({ values: f32 }), false)
  assert.equal(readTableBarValue(f32, 1), 0.25)
  assert.equal(readTableBarValue(f32, 2), 0.75)

  const arr = [0.1, 0.9]
  assert.equal(isQuantizedTableBars({ values: arr }), false)
  assert.equal(readTableBarValue(arr, 1), 0.9)
})
