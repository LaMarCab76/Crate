import type { Stats } from 'node:fs'
import { extname, relative } from 'node:path'
import { AUDIO_EXTENSIONS } from './audioExtensions.ts'

const IGNORED_FILENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])

export type WatchStatsLike = Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink'>

// Chokidar v5 `ignored` predicate. Runs both before stat (stats === undefined)
// and after stat (stats defined). Filters out `.crate/**`, dotfiles/hidden
// metadata directories, `.lrc` sidecars, staging/temp artifacts, symlinks, and
// non-audio files so they neither waste watcher resources nor create
// LibraryBackup -> mirror self-trigger loops.
export function shouldIgnoreWatchPath(
  folderRoot: string,
  watchPath: string,
  stats?: WatchStatsLike,
): boolean {
  const rel = relative(folderRoot, watchPath)
  // Never ignore the watched library root itself.
  if (rel === '' || rel === '.') return false
  if (rel.startsWith('..')) return true

  const segments = rel.split(/[\\/]+/)
  for (const seg of segments) {
    if (!seg) continue
    // Ignore `.crate/**`, hidden dirs, macOS resource forks (`._*`), dotfiles.
    if (seg.startsWith('.')) return true
  }

  const name = segments[segments.length - 1] ?? ''
  const lower = name.toLowerCase()
  if (IGNORED_FILENAMES.has(lower)) return true
  if (/\.part\.[^/\\]+$/i.test(name)) return true
  if (/\.tmp-[0-9a-f-]{8,}$/i.test(name)) return true
  if (/\.previous-[0-9a-f-]{8,}$/i.test(name)) return true
  if (/\.recovery-/i.test(name)) return true

  if (stats?.isSymbolicLink()) return true
  if (stats?.isDirectory()) return false

  // Always ignore `.lrc` sidecars even on pre-stat/unlink checks.
  const ext = extname(lower)
  if (ext === '.lrc') return true

  // Once chokidar knows the entry is a regular file, keep only audio files.
  if (stats?.isFile()) {
    return !AUDIO_EXTENSIONS.has(ext)
  }

  // Without stats (e.g. pre-stat directory check or unlink), avoid filtering
  // directories that happen to contain dots (like "Vol. 1"). Non-audio files
  // are filtered as soon as stats arrive and again inside file event handlers.
  return false
}
