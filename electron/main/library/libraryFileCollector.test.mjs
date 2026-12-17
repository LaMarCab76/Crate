import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  collectLibraryFiles,
  collectLibraryFilesWithStats,
  LibraryCollectionError,
  statFilesBounded,
} from './libraryFileCollector.ts'

test('bound-concurrent collector traverses nested trees completely and skips hidden dirs/files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'crate-walk-'))
  try {
    const expected = []
    for (let a = 0; a < 6; a++) {
      for (let b = 0; b < 4; b++) {
        const dir = join(root, `artist-${a}`, `album-${b}`)
        await mkdir(dir, { recursive: true })
        const track = join(dir, `01-track.flac`)
        await writeFile(track, `audio-${a}-${b}`)
        expected.push(track)
        await writeFile(join(dir, 'cover.jpg'), 'img')
      }
    }
    await mkdir(join(root, '.crate'), { recursive: true })
    await writeFile(join(root, '.crate', 'hidden.flac'), 'should-skip')

    const found = await collectLibraryFiles(root, name => name.endsWith('.flac'), 8)
    assert.deepEqual(found.sort(), expected.sort())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectLibraryFilesWithStats returns accurate sizes and mtimes while statFilesBounded handles missing files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'crate-stat-'))
  try {
    const fileA = join(root, 'a.flac')
    const fileB = join(root, 'b.flac')
    await writeFile(fileA, 'hello')
    await writeFile(fileB, 'hello world!')

    const collected = await collectLibraryFilesWithStats(root, name => name.endsWith('.flac'))
    const byPath = new Map(collected.map(entry => [entry.path, entry]))
    const statA = await stat(fileA)
    const statB = await stat(fileB)

    assert.equal(byPath.get(fileA)?.size, statA.size)
    assert.equal(byPath.get(fileA)?.mtimeMs, statA.mtimeMs)
    assert.equal(byPath.get(fileB)?.size, statB.size)
    assert.equal(byPath.get(fileB)?.mtimeMs, statB.mtimeMs)

    const missing = join(root, 'gone.flac')
    const statted = await statFilesBounded([fileA, missing, fileB])
    assert.equal(statted.length, 3)
    assert.equal(statted[0].size, statA.size)
    assert.equal(statted[1].path, missing)
    assert.equal(statted[1].size, null)
    assert.equal(statted[1].mtimeMs, null)
    assert.equal(statted[2].size, statB.size)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collectLibraryFilesWithStats rejects with LibraryCollectionError when root is unavailable', async () => {
  const missingRoot = join(tmpdir(), `crate-missing-${Date.now()}`)
  await assert.rejects(
    collectLibraryFilesWithStats(missingRoot, () => true),
    err => err instanceof LibraryCollectionError && err.path === missingRoot,
  )
})
