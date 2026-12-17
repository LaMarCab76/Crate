import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_WALK_CONCURRENCY = 12
const DEFAULT_STAT_CONCURRENCY = 24

export interface CollectedFileEntry {
  path: string
  size: number | null
  mtimeMs: number | null
}

export class LibraryCollectionError extends Error {
  readonly path: string

  constructor(path: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`Could not completely scan ${path}: ${detail}`, { cause })
    this.name = 'LibraryCollectionError'
    this.path = path
  }
}

// A returned array always represents a complete traversal. Any unreadable
// directory rejects the scan so callers cannot confuse partial results with
// files that were actually removed.
export async function collectLibraryFiles(
  root: string,
  accept: (name: string) => boolean,
  concurrency = DEFAULT_WALK_CONCURRENCY,
): Promise<string[]> {
  const maxConcurrency = Math.max(1, Math.floor(concurrency))
  const out: string[] = []
  const queue: string[] = [root]
  let firstError: unknown = null
  let active = 0

  return new Promise<string[]>((resolve, reject) => {
    const finishIfDone = (): void => {
      if (active > 0) return
      if (firstError !== null) reject(firstError)
      else resolve(out)
    }

    const pump = (): void => {
      while (!firstError && active < maxConcurrency && queue.length > 0) {
        const dir = queue.pop()!
        active += 1
        void (async () => {
          try {
            let entries: Dirent[]
            try {
              entries = await readdir(dir, { withFileTypes: true })
            } catch (err) {
              throw new LibraryCollectionError(dir, err)
            }
            if (firstError !== null) return
            for (const ent of entries) {
              if (ent.name.startsWith('.')) continue
              if (ent.isSymbolicLink()) continue
              const full = join(dir, ent.name)
              if (ent.isDirectory()) queue.push(full)
              else if (ent.isFile() && accept(ent.name)) out.push(full)
            }
          } catch (err) {
            if (firstError === null) {
              firstError = err
              queue.length = 0
            }
          } finally {
            active -= 1
            pump()
            finishIfDone()
          }
        })()
      }
      finishIfDone()
    }

    pump()
  })
}

// Async bounded-concurrency stat for a list of discovered file paths.
// Per-file stat errors yield null size/mtimeMs rather than failing the whole
// scan, matching the safety invariant that only unreadable directories abort.
export async function statFilesBounded(
  paths: readonly string[],
  concurrency = DEFAULT_STAT_CONCURRENCY,
): Promise<CollectedFileEntry[]> {
  const total = paths.length
  if (total === 0) return []
  const maxConcurrency = Math.min(Math.max(1, Math.floor(concurrency)), total)
  const results = new Array<CollectedFileEntry>(total)
  let nextIndex = 0

  const runSlot = async (): Promise<void> => {
    while (nextIndex < total) {
      const idx = nextIndex++
      const filePath = paths[idx]
      try {
        const info = await stat(filePath)
        results[idx] = { path: filePath, size: info.size, mtimeMs: info.mtimeMs }
      } catch {
        results[idx] = { path: filePath, size: null, mtimeMs: null }
      }
    }
  }

  await Promise.all(Array.from({ length: maxConcurrency }, () => runSlot()))
  return results
}

export async function collectLibraryFilesWithStats(
  root: string,
  accept: (name: string) => boolean,
  options?: { walkConcurrency?: number; statConcurrency?: number },
): Promise<CollectedFileEntry[]> {
  const files = await collectLibraryFiles(root, accept, options?.walkConcurrency)
  return statFilesBounded(files, options?.statConcurrency)
}
