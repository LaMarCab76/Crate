import type { Database } from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { parseFile } from 'music-metadata'
import type { DbFolder, DbTrack } from '../../../shared/types/db.ts'
import { requireLocalLibraryTrackPath } from '../library/localLibraryTrackGuard.ts'
import { normalizeIsrcs } from '../library/isrc.ts'
import { ComparisonError, makeItem, type Item, type Progress } from './domain.ts'

type Folder = Pick<DbFolder, 'id' | 'path' | 'provider' | 'role'> & { last_scan: string | null }
type Track = Pick<
  DbTrack,
  | 'id'
  | 'folder_id'
  | 'path'
  | 'provider'
  | 'artist'
  | 'album'
  | 'title'
  | 'duration'
  | 'file_size'
  | 'date_modified'
  | 'extended_metadata'
  | 'artwork_path'
  | 'format'
>

const folderQuery = `SELECT id, path, provider, role,
  (SELECT status FROM library_scan_runs WHERE folder_id=folders.id ORDER BY id DESC LIMIT 1) AS last_scan
  FROM folders WHERE provider='local' AND role='library' ORDER BY id`
const trackQuery = `SELECT t.id,t.folder_id,t.path,t.provider,t.artist,t.album,t.title,t.duration,t.format,
  t.file_size,t.date_modified,t.extended_metadata,t.artwork_path
  FROM tracks t JOIN folders f ON f.id=t.folder_id
  WHERE t.provider='local' AND f.provider='local' AND f.role='library' ORDER BY t.id`

function index(db: Database) {
  return db.transaction(() => {
    const folders = db.prepare<[], Folder>(folderQuery).all()
    const tracks = db.prepare<[], Track>(trackQuery).all()
    const revision = createHash('sha256')
      .update(JSON.stringify([folders, tracks]))
      .digest('hex')
    return { folders, tracks, revision }
  })()
}

function storedCodes(metadata: string | null): string[] | null {
  if (!metadata) return null
  try {
    const value = JSON.parse(metadata)?.isrcs
    return Array.isArray(value) ? normalizeIsrcs(value) : null
  } catch {
    return null
  }
}

async function verifiedRoot(path: string): Promise<string> {
  await access(path, constants.R_OK)
  if (!(await stat(path)).isDirectory()) throw new Error('root')
  return realpath(path)
}

// Runs in the isolated comparison process, with a read-only handle to crate.db.
// An older library gets a lazy ISRC cache here, never a rewrite of its files.
export async function readLocal(db: Database, cache: Database, signal: AbortSignal, progress: Progress) {
  const { folders, tracks, revision } = index(db)
  if (!folders.length)
    throw new ComparisonError('Agregá una biblioteca local en Preferencias para verificar los archivos.')
  const roots = new Map<number, { folder: Folder; real: string }>()
  const result: Item[] = []
  cache.exec(
    'CREATE TABLE IF NOT EXISTS local_codes (id INTEGER PRIMARY KEY, stamp TEXT NOT NULL, codes TEXT NOT NULL)',
  )
  const find = cache.prepare<[number, string], { codes: string }>(
    'SELECT codes FROM local_codes WHERE id=? AND stamp=?',
  )
  const insert = cache.prepare('INSERT OR REPLACE INTO local_codes VALUES (?,?,?)')
  const changed = () =>
    new ComparisonError('La biblioteca local cambió. Esperá a que termine el escaneo y volvé a comparar.')
  const verify = async () => {
    signal.throwIfAborted()
    try {
      for (const root of roots.values()) if ((await verifiedRoot(root.folder.path)) !== root.real) throw changed()
      if (index(db).revision !== revision) throw changed()
    } catch {
      throw changed()
    }
  }
  try {
    for (const folder of folders) {
      signal.throwIfAborted()
      if (folder.last_scan === 'running') throw changed()
      if (folder.last_scan === 'failed')
        throw new ComparisonError(
          'El último escaneo local falló. Revisá las carpetas en Preferencias y volvé a escanear.',
        )
      roots.set(folder.id, { folder, real: await verifiedRoot(folder.path) })
    }
    for (let start = 0; start < tracks.length; start += 24) {
      signal.throwIfAborted()
      const batch = await Promise.all(
        tracks.slice(start, start + 24).map(async track => {
          const root = roots.get(track.folder_id)!
          const path = requireLocalLibraryTrackPath({ track, folder: root.folder })
          const actual = await realpath(path)
          requireLocalLibraryTrackPath({
            track: { ...track, path: actual },
            folder: { ...root.folder, path: root.real },
          })
          const file = await stat(actual)
          if (
            !file.isFile() ||
            (track.file_size != null && file.size !== track.file_size) ||
            (track.date_modified && Math.abs(Date.parse(track.date_modified) - file.mtimeMs) > 1000)
          )
            throw changed()
          const stamp = [file.dev, file.ino, file.size, file.mtimeMs].join('-')
          let isrcs = storedCodes(track.extended_metadata)
          let cached = false
          if (isrcs === null) {
            const hit = find.get(track.id, stamp)
            if (hit) isrcs = JSON.parse(hit.codes) as string[]
            else {
              try {
                const tags = await parseFile(actual, { skipCovers: true, includeChapters: false })
                isrcs = normalizeIsrcs(tags.common.isrc)
                cached = true
              } catch {
                // Missing/unsupported optional tags do not erase an indexed track.
                await access(actual, constants.R_OK)
                isrcs = []
              }
            }
          }
          const item = makeItem('local', 'library', {
            id: track.id + '-' + stamp,
            title: track.title,
            artist: track.artist,
            album: track.album,
            durationMs: track.duration * 1000,
            isrcs,
            format: track.format,
            artwork:
              track.artwork_path && /^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|gif|webp)$/i.test(track.artwork_path)
                ? track.artwork_path
                : undefined,
          })
          return { item, cached, id: track.id, stamp }
        }),
      )
      signal.throwIfAborted()
      cache.transaction(() => {
        for (const { item, cached, id, stamp } of batch) {
          if (cached) insert.run(id, stamp, JSON.stringify(item.isrcs))
          result.push(item)
        }
      })()
      progress({ phase: 'local', done: result.length, total: tracks.length })
    }
    return { items: result, verify }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ComparisonError) throw error
    throw new ComparisonError(
      'Hay carpetas o archivos locales sin acceso. Conectá el disco y comprobá los permisos.',
    )
  }
}
