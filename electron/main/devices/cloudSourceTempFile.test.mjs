import { strict as assert } from 'node:assert'
import { access, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { withCloudSourceTempFile } from './cloudSourceTempFile.ts'

async function missing(path) {
  await assert.rejects(access(path), error => error.code === 'ENOENT')
}

test('streams bounded chunks to a temp file, preserves mtime, and returns callback result', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-cloud-temp-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const chunks = [
    Buffer.from('cloud '),
    Buffer.alloc(0),
    Buffer.from('audio '),
    Buffer.from('bytes'),
  ]
  const bytes = Buffer.concat(chunks)
  const modified = '2025-02-03T04:05:06.000Z'
  let observedPath = ''
  const events = []

  const result = await withCloudSourceTempFile({
    sizeBytes: bytes.length,
    filename: '../unsafe.flac',
    dateModified: modified,
    tempRoot: root,
    async *downloadChunks() {
      for (const chunk of chunks) {
        events.push(`chunk:${chunk.byteLength}`)
        yield chunk
      }
    },
  }, async path => {
    events.push('callback')
    observedPath = path
    assert.equal(await readFile(path, 'utf8'), bytes.toString())
    assert.equal((await stat(path)).mtime.toISOString(), modified)
    assert.equal(path.includes(`${join(root, 'crate-device-cloud-')}`), true)
    assert.equal(path.endsWith('unsafe.flac'), true)
    return 42
  })

  assert.equal(result, 42)
  assert.deepEqual(events, ['chunk:6', 'chunk:0', 'chunk:6', 'chunk:5', 'callback'])
  await missing(observedPath)
})

test('removes the temp file and directory when the callback fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-cloud-temp-error-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let observedPath = ''

  await assert.rejects(withCloudSourceTempFile({
    sizeBytes: 3,
    filename: 'track.flac',
    dateModified: null,
    tempRoot: root,
    async *downloadChunks() {
      yield Buffer.from('ab')
      yield Buffer.from('c')
    },
  }, async path => {
    observedPath = path
    assert.equal(await readFile(path, 'utf8'), 'abc')
    throw new Error('callback failed')
  }), /callback failed/)

  await missing(observedPath)
  await missing(join(observedPath, '..'))
})

test('does not create a temp directory when the download fails before yielding data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-cloud-download-error-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let callbackCalled = false

  await assert.rejects(withCloudSourceTempFile({
    sizeBytes: 3,
    filename: 'track.flac',
    dateModified: null,
    tempRoot: root,
    async *downloadChunks() {
      throw new Error('download failed')
    },
  }, async () => {
    callbackCalled = true
  }), /download failed/)

  assert.equal(callbackCalled, false)
  assert.deepEqual(await readdir(root), [])
})

test('cleans up the temp file and directory when streaming fails mid-download', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-cloud-midstream-error-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let callbackCalled = false

  await assert.rejects(withCloudSourceTempFile({
    sizeBytes: 10,
    filename: 'track.flac',
    dateModified: null,
    tempRoot: root,
    async *downloadChunks() {
      yield Buffer.from('12345')
      throw new Error('connection reset mid-stream')
    },
  }, async () => {
    callbackCalled = true
  }), /connection reset mid-stream/)

  assert.equal(callbackCalled, false)
  assert.deepEqual(await readdir(root), [])
})

test('rejects short or oversized chunk streams and cleans up', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-cloud-size-mismatch-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  await assert.rejects(withCloudSourceTempFile({
    sizeBytes: 10,
    filename: 'short.flac',
    dateModified: null,
    tempRoot: root,
    async *downloadChunks() {
      yield Buffer.from('1234')
    },
  }, async () => {}), /does not match download/)
  assert.deepEqual(await readdir(root), [])

  await assert.rejects(withCloudSourceTempFile({
    sizeBytes: 3,
    filename: 'oversized.flac',
    dateModified: null,
    tempRoot: root,
    async *downloadChunks() {
      yield Buffer.from('12')
      yield Buffer.from('34')
    },
  }, async () => {}), /does not match download/)
  assert.deepEqual(await readdir(root), [])
})

test('handles empty zero-byte cloud files cleanly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crate-cloud-empty-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let observedSize = -1

  await withCloudSourceTempFile({
    sizeBytes: 0,
    filename: 'empty.flac',
    dateModified: null,
    tempRoot: root,
    async *downloadChunks() {},
  }, async path => {
    observedSize = (await stat(path)).size
  })

  assert.equal(observedSize, 0)
  assert.deepEqual(await readdir(root), [])
})
