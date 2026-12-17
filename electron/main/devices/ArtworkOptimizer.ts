import { nativeImage } from 'electron'
import { createRequire } from 'node:module'
import type { IPicture } from 'node-taglib-sharp'
import { clampDeviceArtworkEdge } from '@shared/constants/device-sync'
import { parseImageHeaderDimensions, resolveImageDimensions } from './artworkImageDimensions'
import { resizedArtworkOutcome } from './artworkOptimizationGuards'

type TagLibModule = typeof import('node-taglib-sharp')

let taglibModule: TagLibModule | null = null

function getTagLib(): TagLibModule {
  if (!taglibModule) {
    taglibModule = createRequire(import.meta.url)('node-taglib-sharp') as TagLibModule
  }
  return taglibModule
}

const JPEG_QUALITY = 85

type SupportedArtworkFormat = 'jpeg' | 'png'

export interface EmbeddedArtworkOptimizationResult {
  scannedPictures: number
  optimizedPictures: number
  skippedPictures: number
  bytesSaved: number
}

function emptyResult(): EmbeddedArtworkOptimizationResult {
  return {
    scannedPictures: 0,
    optimizedPictures: 0,
    skippedPictures: 0,
    bytesSaved: 0,
  }
}

function filenameWithExtension(filename: string | null | undefined, extension: string): string {
  const cleaned = (filename ?? '').trim()
  if (!cleaned) return `cover.${extension}`
  return cleaned.replace(/\.[^.]+$/, '') + `.${extension}`
}

function detectArtworkFormat(picture: IPicture, data: Buffer): SupportedArtworkFormat | null {
  const mimeType = (picture.mimeType ?? '').toLowerCase()
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpeg'
  if (mimeType === 'image/png') return 'png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpeg'
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'png'
  }
  return null
}

function encodeResizedArtwork(
  image: Electron.NativeImage,
  format: SupportedArtworkFormat,
): { data: Buffer; mimeType: string; extension: string } {
  if (format === 'png') {
    return {
      data: image.toPNG(),
      mimeType: 'image/png',
      extension: 'png',
    }
  }

  return {
    data: image.toJPEG(JPEG_QUALITY),
    mimeType: 'image/jpeg',
    extension: 'jpg',
  }
}

function resizePicture(
  picture: IPicture,
  maxEdge: number,
): { picture: IPicture; optimized: boolean; bytesSaved: number } {
  const original = Buffer.from(picture.data.toByteArray())
  const format = detectArtworkFormat(picture, original)
  if (!format) return { picture, optimized: false, bytesSaved: 0 }

  const headerSize = parseImageHeaderDimensions(original)
  if (headerSize && headerSize.width <= maxEdge && headerSize.height <= maxEdge) {
    return { picture, optimized: false, bytesSaved: 0 }
  }

  const image = nativeImage.createFromBuffer(original)
  if (image.isEmpty()) return { picture, optimized: false, bytesSaved: 0 }

  const size = image.getSize()
  if (size.width <= maxEdge && size.height <= maxEdge) {
    return { picture, optimized: false, bytesSaved: 0 }
  }

  const scale = Math.min(maxEdge / size.width, maxEdge / size.height)
  const width = Math.max(1, Math.round(size.width * scale))
  const height = Math.max(1, Math.round(size.height * scale))
  const resized = image.resize({ width, height, quality: 'best' })
  const encoded = encodeResizedArtwork(resized, format)

  const { ByteVector, Picture, PictureType } = getTagLib()
  const next = Picture.fromFullData(
    ByteVector.fromByteArray(encoded.data),
    picture.type ?? PictureType.FrontCover,
    encoded.mimeType,
    picture.description || 'cover',
  )
  next.filename = filenameWithExtension(picture.filename, encoded.extension)
  const outcome = resizedArtworkOutcome(original.byteLength, encoded.data.byteLength)
  return {
    picture: next,
    optimized: outcome.optimized,
    bytesSaved: outcome.bytesSaved,
  }
}

export function optimizeEmbeddedArtwork(filePath: string, maxEdge: number): EmbeddedArtworkOptimizationResult {
  const effectiveMaxEdge = clampDeviceArtworkEdge(maxEdge)
  const { File } = getTagLib()
  const file = File.createFromPath(filePath)
  try {
    if (file.isPossiblyCorrupt) {
      return emptyResult()
    }
    if (!file.isWritable) return emptyResult()

    const pictures = file.tag.pictures ?? []
    if (pictures.length === 0) return emptyResult()

    const result = emptyResult()
    const nextPictures: IPicture[] = []
    let changed = false

    for (const picture of pictures) {
      result.scannedPictures += 1
      const next = resizePicture(picture, effectiveMaxEdge)
      nextPictures.push(next.picture)
      if (next.optimized) {
        changed = true
        result.optimizedPictures += 1
        result.bytesSaved += next.bytesSaved
      } else {
        result.skippedPictures += 1
      }
    }

    if (changed) {
      file.tag.pictures = nextPictures
      file.save()
    }

    return result
  } finally {
    file.dispose()
  }
}

export interface EmbeddedArtworkProbePicture {
  format: SupportedArtworkFormat | null
  width: number | null
  height: number | null
}

export interface EmbeddedArtworkProbe {
  title: string
  artist: string
  album: string
  pictures: EmbeddedArtworkProbePicture[]
}

// Read-only counterpart to optimizeEmbeddedArtwork: opens the file once, reads
// the basic tags and the embedded pictures' decoded dimensions, and reports them
// WITHOUT writing anything. Used by the device "Optimizar" analysis. Does not
// gate on file.isWritable (analysis must report oversized art on read-only files
// too). Throws on a possibly-corrupt file so the caller can count it as an error.
export function probeEmbeddedArtwork(filePath: string): EmbeddedArtworkProbe {
  const { File } = getTagLib()
  const file = File.createFromPath(filePath)
  try {
    if (file.isPossiblyCorrupt) {
      throw new Error('Audio file is possibly corrupt')
    }
    const tag = file.tag
    const title = (tag?.title ?? '').trim()
    const artist = (tag?.firstPerformer ?? '').trim()
    const album = (tag?.album ?? '').trim()
    const pictures: EmbeddedArtworkProbePicture[] = []

    for (const picture of tag?.pictures ?? []) {
      const data = Buffer.from(picture.data.toByteArray())
      const format = detectArtworkFormat(picture, data)
      if (!format) {
        pictures.push({ format: null, width: null, height: null })
        continue
      }
      const size = resolveImageDimensions(data, () => {
        const image = nativeImage.createFromBuffer(data)
        if (image.isEmpty()) return null
        return image.getSize()
      })
      if (!size) {
        pictures.push({ format, width: null, height: null })
        continue
      }
      pictures.push({ format, width: size.width, height: size.height })
    }

    return { title, artist, album, pictures }
  } finally {
    file.dispose()
  }
}
