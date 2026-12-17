import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { test } from 'node:test'
import { shouldIgnoreWatchPath } from './folderWatcherFilter.ts'

const fileStat = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }
const dirStat = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
const linkStat = { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true }

const ROOT = '/Volumes/Music'

test('watcher filter never ignores the watched root or normal directories (including dots in names)', () => {
  assert.equal(shouldIgnoreWatchPath(ROOT, ROOT), false)
  assert.equal(shouldIgnoreWatchPath(ROOT, ROOT, dirStat), false)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Dr. Dre', 'Vol. 1')), false)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Dr. Dre', 'Vol. 1'), dirStat), false)
})

test('watcher filter ignores .crate metadata, hidden files, OS junk, and temp staging files', () => {
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, '.crate')), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, '.crate', 'library.yaml')), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, '.crate', 'library.yaml'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, '.crate', 'lyrics-index.json'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '.DS_Store'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '._01.flac'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', 'Thumbs.db'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', 'desktop.ini'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '01.flac.tmp-12345678')), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '01.flac.part.abc')), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', 'library.yaml.previous-12345678')), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', 'link.flac'), linkStat), true)
})

test('watcher filter ignores .lrc sidecars and non-audio files while allowing audio files', () => {
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '01.lrc')), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '01.LRC'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', 'cover.jpg'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', 'notes.txt'), fileStat), true)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '01.flac'), fileStat), false)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '02.MP3'), fileStat), false)
  assert.equal(shouldIgnoreWatchPath(ROOT, join(ROOT, 'Album', '03.m4a'), fileStat), false)
})

test('watcher filter rejects paths outside the watched root', () => {
  assert.equal(shouldIgnoreWatchPath(ROOT, '/Volumes/Other/01.flac', fileStat), true)
})
