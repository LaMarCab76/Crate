import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  parseImageHeaderDimensions,
  parseJpegDimensions,
  parsePngDimensions,
  resolveImageDimensions,
} from './artworkImageDimensions.ts'

function buildPngHeader(width, height, { chunkLength = 13, chunkType = 'IHDR' } = {}) {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(chunkLength, 8)
  buf.write(chunkType, 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function jpegSegment(marker, payload) {
  const len = payload.length + 2
  return Buffer.concat([
    Buffer.from([0xff, marker, (len >> 8) & 0xff, len & 0xff]),
    payload,
  ])
}

function sofPayload(width, height, components = 3) {
  const buf = Buffer.alloc(6 + components * 3)
  buf[0] = 8 // sample precision
  buf.writeUInt16BE(height, 1)
  buf.writeUInt16BE(width, 3)
  buf[5] = components
  return buf
}

function buildJpeg({ sofMarker = 0xc0, width = 1200, height = 800, prefixSegments = [], fillBytes = 0 } = {}) {
  const padding = Buffer.alloc(fillBytes, 0xff)
  const sof = jpegSegment(sofMarker, sofPayload(width, height))
  const sos = jpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]))
  const eoi = Buffer.from([0xff, 0xd9])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...prefixSegments,
    padding,
    sof,
    sos,
    Buffer.from([0x12, 0x34, 0x56]),
    eoi,
  ])
}

test('parses PNG IHDR dimensions directly from header bytes', () => {
  assert.deepEqual(parsePngDimensions(buildPngHeader(1400, 1400)), { width: 1400, height: 1400 })
  assert.deepEqual(parseImageHeaderDimensions(buildPngHeader(640, 480)), { width: 640, height: 480 })
  assert.equal(parsePngDimensions(buildPngHeader(100, 100, { chunkLength: 12 })), null)
  assert.equal(parsePngDimensions(buildPngHeader(100, 100, { chunkType: 'IDAT' })), null)
  assert.equal(parsePngDimensions(buildPngHeader(0, 100)), null)
  assert.equal(parsePngDimensions(buildPngHeader(100, 100).subarray(0, 20)), null)
})

test('parses JPEG SOF0, SOF1, SOF2 (progressive), and SOF9 dimensions directly', () => {
  for (const sofMarker of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc9, 0xca, 0xcf]) {
    const jpeg = buildJpeg({ sofMarker, width: 1600, height: 1200 })
    assert.deepEqual(parseJpegDimensions(jpeg), { width: 1600, height: 1200 })
  }
})

test('skips APP1/EXIF thumbnails, DHT (0xC4), DAC (0xCC), and 0xFF fill bytes before main SOF', () => {
  // Embed a complete 160x120 thumbnail JPEG inside an APP1 EXIF segment
  const embeddedThumb = buildJpeg({ sofMarker: 0xc0, width: 160, height: 120 })
  const app1 = jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), embeddedThumb]))
  const dqt = jpegSegment(0xdb, Buffer.alloc(65, 1))
  // DHT (0xC4) and DAC (0xCC) are in 0xC0..0xCF range but are NOT SOF frames
  const dht = jpegSegment(0xc4, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]))
  const dac = jpegSegment(0xcc, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]))

  const mainJpeg = buildJpeg({
    sofMarker: 0xc2,
    width: 2400,
    height: 2400,
    prefixSegments: [app1, dqt, dht, dac],
    fillBytes: 3,
  })

  assert.deepEqual(parseImageHeaderDimensions(mainJpeg), { width: 2400, height: 2400 })
})

test('returns null on JPEG with zero height (DNL), truncated header, or SOS without SOF', () => {
  assert.equal(parseJpegDimensions(buildJpeg({ width: 800, height: 0 })), null)
  assert.equal(parseJpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08])), null)
  const sosOnly = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00])),
    // Fake SOF bytes inside entropy scan payload must NOT be parsed
    jpegSegment(0xc0, sofPayload(999, 999)),
    Buffer.from([0xff, 0xd9]),
  ])
  assert.equal(parseJpegDimensions(sosOnly), null)
})

test('resolveImageDimensions skips fallback for valid JPEG/PNG and invokes fallback for unrecognized formats', () => {
  let fallbackCalls = 0
  const jpeg = buildJpeg({ width: 1000, height: 900 })
  const png = buildPngHeader(512, 512)

  assert.deepEqual(
    resolveImageDimensions(jpeg, () => {
      fallbackCalls += 1
      return { width: 1, height: 1 }
    }),
    { width: 1000, height: 900 },
  )
  assert.deepEqual(
    resolveImageDimensions(png, () => {
      fallbackCalls += 1
      return { width: 1, height: 1 }
    }),
    { width: 512, height: 512 },
  )
  assert.equal(fallbackCalls, 0)

  // Unrecognized formats (WebP, GIF, BMP) fall back cleanly
  const webp = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00')
  const gif = Buffer.from('GIF89a\x20\x00\x20\x00')
  const bmp = Buffer.from('BM\x36\x00\x00\x00')

  for (const payload of [webp, gif, bmp]) {
    const resolved = resolveImageDimensions(payload, () => {
      fallbackCalls += 1
      return { width: 320, height: 240 }
    })
    assert.deepEqual(resolved, { width: 320, height: 240 })
  }
  assert.equal(fallbackCalls, 3)

  // Fallback returning null propagates null
  assert.equal(resolveImageDimensions(bmp, () => null), null)
})
