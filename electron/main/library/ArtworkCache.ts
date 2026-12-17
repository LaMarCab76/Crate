import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname, join } from 'node:path'

let cacheDir: string | null = null
// Content-addressed filenames known to exist in `cacheDir` (avoids repeated
// existsSync syscalls across tracks sharing the same album artwork).
const knownArtworkFilenames = new Set<string>()
// Keys (`<width>/<filename>`) whose thumbnail already exists on disk.
const knownThumbnailKeys = new Set<string>()
// Keys (`<width>/<filename>`) that do not benefit from downscaling (e.g.
// already <= target width or animated GIF). Bounded so memory stays flat.
const skippedThumbnailKeys = new Set<string>()
const MAX_SKIPPED_THUMBNAIL_KEYS = 4096
// Deduplicates concurrent thumbnail generation for the same (width, filename).
const inFlightThumbnails = new Map<string, Promise<ArtworkThumbnailResult | null>>()

export const ARTWORK_THUMBNAIL_WIDTHS = [256, 512] as const
export type ArtworkThumbnailWidth = (typeof ARTWORK_THUMBNAIL_WIDTHS)[number]

export interface ArtworkThumbnailResult {
  path: string
  contentType: string
  size: number
}

// Inject the artwork directory explicitly. Used by the library worker
// (utilityProcess), where Electron's `app` module — and thus
// `app.getPath('userData')` — is unavailable. The main process keeps using the
// lazy `app.getPath` default in ensureCacheDir().
export function setArtworkDir(dir: string): void {
  if (cacheDir !== dir) {
    knownArtworkFilenames.clear()
    knownThumbnailKeys.clear()
    skippedThumbnailKeys.clear()
  }
  cacheDir = dir
  mkdirSync(cacheDir, { recursive: true })
}

function isUtilityWorkerProcess(): boolean {
  return typeof process !== 'undefined' && 'parentPort' in process && (process as { parentPort?: unknown }).parentPort != null
}

function loadElectronLazy(): typeof import('electron') | null {
  if (isUtilityWorkerProcess()) return null
  try {
    return createRequire(import.meta.url)('electron') as typeof import('electron')
  } catch {
    return null
  }
}

function ensureCacheDir(): string {
  if (cacheDir) return cacheDir
  // Lazy require keeps `electron` out of the worker bundle's eval path: the
  // worker always calls setArtworkDir() first, so it never reaches this branch.
  // createRequire is needed because the bundle is ESM (no global `require`).
  const electron = loadElectronLazy()
  if (!electron?.app) {
    throw new Error('Artwork cache directory not configured (call setArtworkDir first)')
  }
  cacheDir = join(electron.app.getPath('userData'), 'artwork')
  mkdirSync(cacheDir, { recursive: true })
  return cacheDir
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg':  'jpg',
  'image/png':  'png',
  'image/gif':  'gif',
  'image/webp': 'webp',
}

const MIME_BY_EXT: Record<string, string> = {
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png':  'image/png',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
}

function extFromMime(mime: string | undefined): string {
  if (!mime) return 'jpg'
  return EXT_BY_MIME[mime.toLowerCase()] ?? 'jpg'
}

export function artworkMimeType(filename: string): string {
  const ext = extname(filename).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export function parseArtworkThumbnailWidth(raw: string | null | undefined): ArtworkThumbnailWidth | null {
  if (!raw) return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n <= 256) return 256
  if (n <= 512) return 512
  return null
}

export interface ArtworkSaveResult {
  path: string // absolute file path on disk
  filename: string // just the hashed filename (e.g. "abc123.jpg")
  sha1: string
}

// Stores the picture buffer into userData/artwork/<sha1>.<ext>, returning the
// path. If a file with the same sha1 already exists we skip the write.
export function saveArtwork(picture: Buffer, mime?: string): ArtworkSaveResult {
  const dir = ensureCacheDir()
  const sha1 = createHash('sha1').update(picture).digest('hex')
  const ext = extFromMime(mime)
  const filename = `${sha1}.${ext}`
  const path = join(dir, filename)
  if (!knownArtworkFilenames.has(filename)) {
    if (!existsSync(path)) {
      writeFileSync(path, picture)
    }
    knownArtworkFilenames.add(filename)
  }
  return { path, filename, sha1 }
}

export function artworkAbsolutePath(filename: string): string {
  return join(ensureCacheDir(), filename)
}

export function artworkThumbnailPath(
  filename: string,
  width: ArtworkThumbnailWidth,
  baseDir?: string,
): string {
  const dir = baseDir ?? ensureCacheDir()
  return join(dir, 'thumbs', String(width), filename)
}

function rememberSkippedThumbnail(key: string): void {
  if (skippedThumbnailKeys.size >= MAX_SKIPPED_THUMBNAIL_KEYS) {
    skippedThumbnailKeys.clear()
  }
  skippedThumbnailKeys.add(key)
}

// Lazily generates and caches a downscaled thumbnail under
// `<artworkDir>/thumbs/<width>/<filename>` using Electron's `nativeImage`.
// Returns null when running in the utilityProcess worker, when the image is
// already <= target width (or GIF), or on any decode/resize failure so callers
// can safely fall back to serving the original file.
export async function ensureArtworkThumbnail(
  filename: string,
  width: ArtworkThumbnailWidth,
  baseDir?: string,
): Promise<ArtworkThumbnailResult | null> {
  const ext = extname(filename).toLowerCase()
  // Preserve GIFs (potentially animated) without flattening to a static frame.
  if (ext === '.gif') return null

  const dir = baseDir ?? ensureCacheDir()
  const key = `${dir}:${width}/${filename}`
  if (skippedThumbnailKeys.has(key)) return null

  const thumbPath = artworkThumbnailPath(filename, width, dir)
  const thumbContentType = ext === '.png' ? 'image/png' : 'image/jpeg'

  // Fast path: thumbnail already on disk.
  if (knownThumbnailKeys.has(key)) {
    try {
      const info = await stat(thumbPath)
      if (info.isFile()) return { path: thumbPath, contentType: thumbContentType, size: info.size }
    } catch {
      knownThumbnailKeys.delete(key)
    }
  } else {
    try {
      const info = await stat(thumbPath)
      if (info.isFile()) {
        knownThumbnailKeys.add(key)
        return { path: thumbPath, contentType: thumbContentType, size: info.size }
      }
    } catch {
      // Cache miss — generate lazily below.
    }
  }

  const existingTask = inFlightThumbnails.get(key)
  if (existingTask) return existingTask

  const task = (async (): Promise<ArtworkThumbnailResult | null> => {
    const electron = loadElectronLazy()
    const nativeImage = electron?.nativeImage
    if (!nativeImage?.createFromPath) return null

    const sourcePath = join(dir, filename)
    try {
      const srcStat = await stat(sourcePath)
      if (!srcStat.isFile()) return null
    } catch {
      return null
    }

    try {
      const image = nativeImage.createFromPath(sourcePath)
      if (image.isEmpty()) return null
      const size = image.getSize()
      if (size.width <= 0 || size.height <= 0) return null
      // Do not upscale small artwork or duplicate images already within bucket.
      if (size.width <= width && size.height <= width) {
        rememberSkippedThumbnail(key)
        return null
      }

      const resizeOpts = size.width >= size.height
        ? { width, quality: 'good' as const }
        : { height: width, quality: 'good' as const }
      const resized = image.resize(resizeOpts)
      if (resized.isEmpty()) return null

      const encoded = ext === '.png' ? resized.toPNG() : resized.toJPEG(85)
      if (encoded.length === 0) return null

      const thumbDir = join(dir, 'thumbs', String(width))
      await mkdir(thumbDir, { recursive: true })
      const tmpPath = `${thumbPath}.tmp-${randomUUID()}`
      try {
        await writeFile(tmpPath, encoded)
        await rename(tmpPath, thumbPath)
      } catch (writeErr) {
        await unlink(tmpPath).catch(() => {})
        throw writeErr
      }

      knownThumbnailKeys.add(key)
      return { path: thumbPath, contentType: thumbContentType, size: encoded.length }
    } catch {
      return null
    }
  })().finally(() => {
    inFlightThumbnails.delete(key)
  })

  inFlightThumbnails.set(key, task)
  return task
}
