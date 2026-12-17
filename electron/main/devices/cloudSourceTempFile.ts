import { mkdtemp, open, rm, stat, utimes, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sanitizeSegment } from './cloudDeviceRelativePath.ts'

export interface CloudSourceMaterialization {
  sizeBytes: number
  filename: string
  dateModified: string | null
  downloadChunks: () => AsyncIterable<Uint8Array>
  tempRoot?: string
}

/** Streams a cloud object to a temporary file in bounded chunks (without holding
 * the entire file in RAM) and keeps its temporary directory alive only for the
 * duration of the callback. */
export async function withCloudSourceTempFile<T>(
  source: CloudSourceMaterialization,
  run: (localPath: string) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(source.sizeBytes) || source.sizeBytes < 0) {
    throw new Error(`Invalid cloud source size: ${source.sizeBytes}`)
  }

  const safeFilename = sanitizeSegment(source.filename) || 'track'
  const state: {
    tempDir: string | null
    tempPath: string
    handle: FileHandle | null
  } = {
    tempDir: null,
    tempPath: '',
    handle: null,
  }

  const ensureTempFile = async (): Promise<FileHandle> => {
    if (state.handle) return state.handle
    state.tempDir = await mkdtemp(join(source.tempRoot ?? tmpdir(), 'crate-device-cloud-'))
    state.tempPath = join(state.tempDir, safeFilename)
    state.handle = await open(state.tempPath, 'wx')
    return state.handle
  }

  try {
    let totalWritten = 0
    for await (const chunk of source.downloadChunks()) {
      if (chunk.byteLength === 0) continue
      if (totalWritten + chunk.byteLength > source.sizeBytes) {
        throw new Error('Cloud temporary file size does not match download')
      }
      const file = await ensureTempFile()
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset)
        if (bytesWritten <= 0) {
          throw new Error('Failed to write cloud chunk to temporary file')
        }
        offset += bytesWritten
      }
      totalWritten += chunk.byteLength
    }

    if (totalWritten !== source.sizeBytes) {
      throw new Error('Cloud temporary file size does not match download')
    }

    if (source.sizeBytes === 0 && !state.handle) {
      await ensureTempFile()
    }

    if (state.handle) {
      await state.handle.close()
      state.handle = null
    }

    const modified = source.dateModified ? Date.parse(source.dateModified) : Number.NaN
    if (Number.isFinite(modified)) {
      const date = new Date(modified)
      await utimes(state.tempPath, date, date)
    }
    const info = await stat(state.tempPath)
    if (info.size !== source.sizeBytes) {
      throw new Error('Cloud temporary file size does not match download')
    }
    return await run(state.tempPath)
  } finally {
    if (state.handle) {
      await state.handle.close().catch(() => undefined)
    }
    if (state.tempDir) {
      await rm(state.tempDir, { recursive: true, force: true })
    }
  }
}
