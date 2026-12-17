export interface ImageDimensions {
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_IHDR = [0x49, 0x48, 0x44, 0x52]
const MAX_PNG_DIMENSION = 0x7fff_ffff

function readUint16BE(data: Uint8Array, offset: number): number {
  return (data[offset] << 8) | data[offset + 1]
}

function readUint32BE(data: Uint8Array, offset: number): number {
  return (
    data[offset] * 0x1000000 +
    ((data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3])
  )
}

/** Parses width and height from a PNG IHDR chunk without decoding pixels. */
export function parsePngDimensions(data: Uint8Array): ImageDimensions | null {
  if (data.byteLength < 24) return null
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (data[i] !== PNG_SIGNATURE[i]) return null
  }
  const chunkLength = readUint32BE(data, 8)
  if (chunkLength !== 13) return null
  for (let i = 0; i < PNG_IHDR.length; i += 1) {
    if (data[12 + i] !== PNG_IHDR[i]) return null
  }
  const width = readUint32BE(data, 16)
  const height = readUint32BE(data, 20)
  if (width <= 0 || height <= 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
    return null
  }
  return { width, height }
}

function isJpegSofMarker(marker: number): boolean {
  // SOF0..SOF15 are 0xC0..0xCF excluding:
  //   0xC4 = DHT (Define Huffman Table)
  //   0xC8 = JPG (JPEG extensions)
  //   0xCC = DAC (Define Arithmetic Coding)
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

/** Parses width and height from a JPEG SOF0..SOF15 segment without decoding pixels.
 * Skips APP/EXIF/DQT/DHT segments by length so embedded EXIF thumbnails are never
 * mistaken for the primary frame. */
export function parseJpegDimensions(data: Uint8Array): ImageDimensions | null {
  if (data.byteLength < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null
  let offset = 2

  while (offset < data.byteLength) {
    if (data[offset] !== 0xff) return null
    while (offset < data.byteLength && data[offset] === 0xff) {
      offset += 1
    }
    if (offset >= data.byteLength) return null

    const marker = data[offset]
    offset += 1

    if (marker === 0x00) return null
    // Standalone markers without a length field (TEM, RST0..RST7, SOI)
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    // EOI or SOS (Start of Scan): SOF always precedes entropy-coded scan data
    if (marker === 0xd9 || marker === 0xda) {
      return null
    }

    if (offset + 2 > data.byteLength) return null
    const segmentLength = readUint16BE(data, offset)
    if (segmentLength < 2 || offset + segmentLength > data.byteLength) return null

    if (isJpegSofMarker(marker)) {
      if (segmentLength < 7) return null
      const height = readUint16BE(data, offset + 3)
      const width = readUint16BE(data, offset + 5)
      if (width <= 0 || height <= 0) return null
      return { width, height }
    }

    offset += segmentLength
  }

  return null
}

/** Fast header-only dimension parser for PNG and JPEG buffers. Returns null for
 * unrecognized, truncated, or non-standard payloads so callers can fall back to
 * full decoding. */
export function parseImageHeaderDimensions(data: Uint8Array): ImageDimensions | null {
  return parsePngDimensions(data) ?? parseJpegDimensions(data)
}

export function resolveImageDimensions(
  data: Uint8Array,
  fallbackDecode: (data: Uint8Array) => ImageDimensions | null,
): ImageDimensions | null {
  const parsed = parseImageHeaderDimensions(data)
  if (parsed) return parsed
  return fallbackDecode(data)
}
