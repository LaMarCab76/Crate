import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  artworkMimeType,
  artworkThumbnailPath,
  ensureArtworkThumbnail,
  parseArtworkThumbnailWidth,
  saveArtwork,
  setArtworkDir,
} from './ArtworkCache.ts'

test('parseArtworkThumbnailWidth buckets requested sizes to 256 or 512 and skips larger/invalid inputs', () => {
  assert.equal(parseArtworkThumbnailWidth(null), null)
  assert.equal(parseArtworkThumbnailWidth(''), null)
  assert.equal(parseArtworkThumbnailWidth('abc'), null)
  assert.equal(parseArtworkThumbnailWidth('0'), null)
  assert.equal(parseArtworkThumbnailWidth('-10'), null)
  assert.equal(parseArtworkThumbnailWidth('64'), 256)
  assert.equal(parseArtworkThumbnailWidth('256'), 256)
  assert.equal(parseArtworkThumbnailWidth('300'), 512)
  assert.equal(parseArtworkThumbnailWidth('512'), 512)
  assert.equal(parseArtworkThumbnailWidth('1024'), null)
})

test('saveArtwork writes content-addressed files once and reuses in-memory cache on repeats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-artwork-cache-'))
  try {
    setArtworkDir(dir)
    const payload = Buffer.from('fake-jpeg-bytes-for-album-cover')
    const first = saveArtwork(payload, 'image/jpeg')
    assert.equal(first.filename, `${first.sha1}.jpg`)
    assert.equal(first.path, join(dir, first.filename))
    assert.deepEqual(await readFile(first.path), payload)

    // Subsequent save with identical bytes returns same metadata without rewriting.
    const second = saveArtwork(payload, 'image/jpeg')
    assert.deepEqual(second, first)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('artworkThumbnailPath and artworkMimeType produce expected paths and MIME types', () => {
  const dir = '/tmp/crate-art'
  assert.equal(artworkThumbnailPath('abc.jpg', 256, dir), join(dir, 'thumbs', '256', 'abc.jpg'))
  assert.equal(artworkThumbnailPath('abc.png', 512, dir), join(dir, 'thumbs', '512', 'abc.png'))
  assert.equal(artworkMimeType('abc.jpg'), 'image/jpeg')
  assert.equal(artworkMimeType('abc.png'), 'image/png')
  assert.equal(artworkMimeType('abc.webp'), 'image/webp')
  assert.equal(artworkMimeType('abc.gif'), 'image/gif')
})

test('ensureArtworkThumbnail returns null cleanly when Electron nativeImage is unavailable or for GIFs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-artwork-thumb-'))
  try {
    setArtworkDir(dir)
    await writeFile(join(dir, 'cover.jpg'), Buffer.from('not-a-real-jpeg'))
    await writeFile(join(dir, 'anim.gif'), Buffer.from('GIF89a'))

    assert.equal(await ensureArtworkThumbnail('anim.gif', 256, dir), null)
    // Outside Electron main process (plain Node test), nativeImage is absent -> safe null fallback.
    assert.equal(await ensureArtworkThumbnail('cover.jpg', 256, dir), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
