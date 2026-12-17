import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setCrateAudioNativeDirectory } from '../../audio/native/crateAudioPaths.ts'
import {
  CHROMAPRINT_PROVIDER_VERSION,
  ChromaprintFingerprintProvider,
} from './ChromaprintFingerprintProvider.ts'
import {
  DefaultChromaprintSourceResolver,
  parseOneDriveFingerprintLocator,
} from './ChromaprintSourceResolver.ts'
import {
  ChromaprintSession,
  fingerprintPcm,
  fingerprintPcmAsync,
  getChromaprintAvailability,
} from './chromaprint-ffi.ts'
import { setChromaprintNativeDirectory } from './chromaprint-paths.ts'
import { FfmpegChromaprintPcmDecoder } from './FfmpegChromaprintPcmDecoder.ts'

function source(overrides = {}) {
  return {
    trackId: 7,
    provider: 'local',
    locator: '/music/song.flac',
    fileSize: 8,
    dateModified: null,
    etag: null,
    ...overrides,
  }
}

function available() {
  return { available: true, version: '1.6.0', path: '/native/libchromaprint' }
}

test('streams PCM into a session and always cleans up the resolved source', async () => {
  const events = []
  const session = {
    feed(samples) { events.push(`feed:${samples.length}`) },
    finish() {
      events.push('finish')
      return {
        algorithm: 1,
        sampleRate: 8_000,
        itemDurationSamples: 1_000,
        delaySamples: 2_000,
        values: Uint32Array.from([1, 2, 3]),
      }
    },
    close() { events.push('close') },
  }
  const provider = new ChromaprintFingerprintProvider(
    {
      async resolve() {
        events.push('resolve')
        return {
          localPath: '/tmp/cloud-song.flac',
          verifyUnchanged: async () => { events.push('verify') },
          cleanup: async () => { events.push('cleanup') },
        }
      },
    },
    {
      async decode(path, sink) {
        assert.equal(path, '/tmp/cloud-song.flac')
        sink.start({ sampleRate: 8_000, channels: 2 })
        sink.write(Int16Array.from([1, 2, 3, 4]))
        return {}
      },
    },
    { availability: available, createSession: () => session },
  )

  const fingerprint = await provider.fingerprint(source())
  assert.equal(provider.algorithm, 'chromaprint')
  assert.equal(provider.algorithmVersion, CHROMAPRINT_PROVIDER_VERSION)
  assert.equal(fingerprint.framesPerSecond, 8)
  assert.equal(fingerprint.delaySeconds, 0.25)
  assert.equal(fingerprint.durationSeconds, 4 / (8_000 * 2))
  assert.deepEqual([...fingerprint.frames], [1, 2, 3])
  assert.deepEqual(events, ['resolve', 'feed:4', 'verify', 'finish', 'close', 'cleanup'])
})

test('closes the session and removes the temp source after decode failure', async () => {
  const events = []
  const provider = new ChromaprintFingerprintProvider(
    {
      async resolve() {
        return { localPath: '/tmp/song', cleanup: async () => { events.push('cleanup') } }
      },
    },
    {
      async decode(_path, sink) {
        sink.start({ sampleRate: 44_100, channels: 2 })
        sink.write(Int16Array.from([1, 2]))
        throw new Error('decode failed')
      },
    },
    {
      availability: available,
      createSession: () => ({
        feed() {},
        finish() { throw new Error('not reached') },
        close() { events.push('close') },
      }),
    },
  )
  await assert.rejects(provider.fingerprint(source()), /decode failed/)
  assert.deepEqual(events, ['close', 'cleanup'])
})

test('does not resolve or download when Chromaprint is unavailable', async () => {
  let resolved = false
  const provider = new ChromaprintFingerprintProvider(
    { async resolve() { resolved = true; throw new Error('not reached') } },
    { async decode() { throw new Error('not reached') } },
    {
      availability: () => ({
        available: false,
        reason: 'missing_binary',
        detail: 'native binary missing',
        path: '/missing',
      }),
    },
  )
  await assert.rejects(provider.fingerprint(source()), /native binary missing/)
  assert.equal(resolved, false)
})

test('parses strict OneDrive locators without changing identifier case', () => {
  assert.deepEqual(
    parseOneDriveFingerprintLocator('onedrive://Drive-ABC/item%21123'),
    { driveId: 'Drive-ABC', itemId: 'item!123' },
  )
  assert.throws(() => parseOneDriveFingerprintLocator('onedrive://drive/folder/item'), /Invalid OneDrive/)
  assert.throws(() => parseOneDriveFingerprintLocator('onedrive://drive/item%2Fchild'), /item id/)
})

test('streams OneDrive chunks to a bounded temp file and verifies source identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-duplicate-resolver-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const expectedItem = { id: 'item', name: '../Song.flac', size: 8, eTag: 'etag-1', file: {} }
  let itemReads = 0
  const client = {
    async getItem() {
      itemReads += 1
      return { ...expectedItem }
    },
    async *downloadChunks(options) {
      assert.equal(options.sizeBytes, 8)
      yield Uint8Array.from([1, 2, 3])
      yield Uint8Array.from([4, 5, 6, 7, 8])
    },
  }
  const resolver = new DefaultChromaprintSourceResolver({ client, tempRoot: root, maxTempBytes: 16 })
  const resolved = await resolver.resolve(source({
    provider: 'onedrive',
    locator: 'onedrive://drive/item',
    etag: 'etag-1',
  }))
  assert.equal(resolved.localPath.startsWith(root), true)
  assert.equal(resolved.localPath.endsWith('Song.flac'), true)
  assert.deepEqual([...await readFile(resolved.localPath)], [1, 2, 3, 4, 5, 6, 7, 8])
  await resolved.verifyUnchanged()
  assert.equal(itemReads, 2)
  await resolved.cleanup()
  await assert.rejects(access(resolved.localPath), error => error.code === 'ENOENT')
})

test('rejects oversized OneDrive files before creating a temporary directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-duplicate-resolver-limit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resolver = new DefaultChromaprintSourceResolver({
    tempRoot: root,
    maxTempBytes: 7,
    client: {
      async getItem() { return { id: 'item', name: 'song.flac', size: 8, eTag: 'etag' } },
      async *downloadChunks() { throw new Error('not reached') },
    },
  })
  await assert.rejects(resolver.resolve(source({
    provider: 'onedrive',
    locator: 'onedrive://drive/item',
    fileSize: 8,
    etag: 'etag',
  })), /temporary analysis limit/)
  assert.deepEqual(await import('node:fs/promises').then(fs => fs.readdir(root)), [])
})

test('awaits async feedAsync and finishAsync when session supports them', async () => {
  const events = []
  const session = {
    feed() { throw new Error('sync feed should not be called when feedAsync exists') },
    async feedAsync(samples) {
      events.push(`feedAsync:start:${samples.length}`)
      await new Promise(resolve => setTimeout(resolve, 10))
      events.push(`feedAsync:end:${samples.length}`)
    },
    finish() { throw new Error('sync finish should not be called when finishAsync exists') },
    async finishAsync() {
      events.push('finishAsync:start')
      await new Promise(resolve => setTimeout(resolve, 5))
      events.push('finishAsync:end')
      return {
        algorithm: 1,
        sampleRate: 8_000,
        itemDurationSamples: 1_000,
        delaySamples: 2_000,
        values: Uint32Array.from([10, 20, 30]),
      }
    },
    close() { events.push('close') },
  }
  const provider = new ChromaprintFingerprintProvider(
    { async resolve() { return { localPath: '/tmp/song.wav' } } },
    {
      async decode(_path, sink) {
        sink.start({ sampleRate: 8_000, channels: 1 })
        await sink.write(Int16Array.from([1, 2]))
        events.push('after-chunk-1')
        await sink.write(Int16Array.from([3, 4]))
        events.push('after-chunk-2')
        return {}
      },
    },
    { availability: available, createSession: () => session },
  )
  const fp = await provider.fingerprint(source())
  assert.deepEqual([...fp.frames], [10, 20, 30])
  assert.deepEqual(events, [
    'feedAsync:start:2',
    'feedAsync:end:2',
    'after-chunk-1',
    'feedAsync:start:2',
    'feedAsync:end:2',
    'after-chunk-2',
    'finishAsync:start',
    'finishAsync:end',
    'close',
  ])
})

function buildWav(sampleRate, channels, interleavedSamples) {
  const dataBytes = interleavedSamples.length * 2
  const wav = Buffer.alloc(44 + dataBytes)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(channels, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * channels * 2, 28)
  wav.writeUInt16LE(channels * 2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < interleavedSamples.length; i += 1) {
    wav.writeInt16LE(interleavedSamples[i], 44 + i * 2)
  }
  return wav
}

test('native async Chromaprint and concurrent multichannel FFmpeg decoding match sync reference', async t => {
  const nativeDir = fileURLToPath(new URL('../../../../native/libs', import.meta.url))
  setChromaprintNativeDirectory(nativeDir)
  setCrateAudioNativeDirectory(nativeDir)
  const availability = getChromaprintAvailability()
  if (!availability.available) {
    t.skip(`native Chromaprint unavailable: ${availability.detail}`)
    return
  }

  const sampleRate = 44_100
  const framesCount = sampleRate * 4 // > 1 chunk at 64K samples when 6-channel (4*44100*6 > 65536)
  const mono = new Int16Array(framesCount)
  for (let i = 0; i < framesCount; i += 1) {
    const time = i / sampleRate
    mono[i] = Math.round(
      (Math.sin(2 * Math.PI * 220 * time) * 0.5
        + Math.sin(2 * Math.PI * 330 * time) * 0.3
        + Math.sin(2 * Math.PI * 440 * time) * 0.2) * 16_000,
    )
  }

  // 1. Direct async FFI matches sync FFI bit-for-bit.
  const syncRaw = fingerprintPcm(mono, sampleRate, 1)
  const asyncRaw = await fingerprintPcmAsync(mono, sampleRate, 1)
  assert.ok(asyncRaw.values instanceof Uint32Array)
  assert.deepEqual([...asyncRaw.values], [...syncRaw.values])

  // 2. Closing a session while feedAsync is in flight defers Free cleanly.
  const closingSession = new ChromaprintSession(sampleRate, 1)
  const pendingFeed = closingSession.feedAsync(mono.subarray(0, 4096))
  closingSession.close()
  await assert.rejects(pendingFeed, /closed/)

  // 3. Multichannel (6ch) WAV reuses a single scratch Int16Array across chunks
  //    and concurrent multi-file decoding produces identical fingerprints.
  const root = await mkdtemp(join(tmpdir(), 'crate-chromaprint-concurrent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sixCh = new Int16Array(framesCount * 6)
  for (let i = 0; i < framesCount; i += 1) {
    const base = i * 6
    for (let ch = 0; ch < 6; ch += 1) sixCh[base + ch] = mono[i]
  }
  const wavPath = join(root, 'surround-6ch.wav')
  await writeFile(wavPath, buildWav(sampleRate, 6, sixCh), { flag: 'wx' })

  const decoder = new FfmpegChromaprintPcmDecoder({ maxConcurrent: 2 })
  const seenBuffers = new Set()
  let chunkCount = 0
  await decoder.decode(wavPath, {
    start(format) {
      assert.equal(format.sampleRate, sampleRate)
      assert.equal(format.channels, 1)
    },
    write(samples) {
      chunkCount += 1
      seenBuffers.add(samples.buffer)
    },
  })
  assert.ok(chunkCount >= 10, `expected multiple chunks for 6ch audio, got ${chunkCount}`)
  assert.equal(seenBuffers.size, 1, 'multichannel downmix must reuse a single scratch Int16Array buffer')

  const provider = new ChromaprintFingerprintProvider(
    { async resolve(src) { return { localPath: src.locator } } },
    decoder,
  )
  const results = await Promise.all(
    [1, 2, 3, 4].map(trackId => provider.fingerprint(source({ trackId, locator: wavPath }))),
  )
  for (const fp of results) {
    assert.deepEqual([...fp.frames], [...syncRaw.values])
  }
})
