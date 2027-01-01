import { strict as assert } from 'node:assert'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { ComparisonService, type Readers } from './service.ts'
import { makeItem, type InternalAction, type RawSong } from './domain.ts'
import { readLocal } from './local.ts'
import { NativeComparison } from './native.ts'
import { readTrackMetadata } from '../library/MetadataExtractor.ts'
import { applyMigrationPlan, buildMigrationCatalog, planMigrations } from '../db/migrationCore.ts'

const native = new NativeComparison(resolve('native/comparison/bin'))
const track = (title: string, id: string, durationMs = 200_000): RawSong => ({
  id,
  title,
  artist: 'Iris Vidal',
  album: 'Puerto',
  durationMs,
})
const signal = new AbortController().signal
const quiet = () => {}
const query = {
  sort: 'default' as const,
  descending: false,
  search: '',
  offset: 0,
  limit: 50,
  filter: 'all' as const,
}
function sources(): Readers {
  return {
    direct: { apple: true, spotify: true },
    native: {
      match: native.match.bind(native),
      imported: native.imported.bind(native),
      apple: async () => [track('Faro (En vivo)', 'a1', 218_000), track('La distancia', 'a2')],
    },
    local: async () => ({
      items: [
        makeItem('local', 'library', track('Faro', '1')),
        makeItem('local', 'library', track('Solo local', '2')),
      ],
      verify: async () => {},
    }),
    spotify: async () => [track('Faro', 's1'), track('La distancia', 's2')],
  }
}

test('real native comparator with private SQLite, manual review, reopening and disconnect', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  let service = new ComparisonService(db, sources())
  const run = (action: InternalAction) => service.run(action, signal, quiet)
  await run({ kind: 'connect', provider: 'spotify' })
  const initial = await run({ kind: 'connect', provider: 'apple' })
  assert.deepEqual(initial.counts, {
    all: 3,
    common: 0,
    manual: 0,
    review: 1,
    missing: 1,
    localOnly: 1,
    noSpotify: 1,
    noApple: 1,
  })
  const detail = service.report(initial.revision).detail(initial.revision, 0)
  assert.equal(detail.reason, 'version')
  assert.equal(detail.tracks.length, 3)
  assert.equal(
    detail.tracks.some(item => 'key' in item),
    false,
  )
  const split = await run({ kind: 'decide', index: 0, revision: initial.revision, same: false })
  assert.equal(split.counts.missing, 2)
  assert.equal(split.counts.review, 0)
  assert.equal(split.counts.all, 4)
  assert.equal(split.counts.manual, 2)
  assert.throws(() => service.report(initial.revision))
  const undo = await run({ kind: 'undo', revision: split.revision })
  assert.deepEqual(undo.counts, initial.counts)
  await run({ kind: 'decide', index: 0, revision: undo.revision, same: true })
  service = new ComparisonService(db, sources())
  const updated = await run({ kind: 'refresh' })
  assert.equal(updated.counts.common, 1)
  assert.equal(updated.counts.manual, 1)
  const page = service
    .report(updated.revision)
    .page({ ...query, revision: updated.revision, search: 'iris', filter: 'manual' })
  assert.equal(page.total, 1)
  const opened = await run({ kind: 'reopen', index: page.rows[0].index, revision: updated.revision, decision: 0 })
  assert.equal(opened.counts.review, 1)
  await run({ kind: 'decide', index: 0, revision: opened.revision, same: false })
  await run({ kind: 'enable', provider: 'apple', enabled: false })
  const resumed = await run({ kind: 'enable', provider: 'apple', enabled: true })
  assert.equal(resumed.counts.manual, 2)
  const removed = await run({ kind: 'disconnect', provider: 'apple' })
  assert.equal(removed.sources.length, 2)
  assert.deepEqual(db.prepare('SELECT * FROM decisions').all(), [])
  assert.ok(!JSON.stringify(db.prepare('SELECT body FROM reports').all()).includes('En vivo'))
  const empty = await run({ kind: 'disconnect', provider: 'spotify' })
  assert.equal(empty.counts.all, 0)
  assert.equal(empty.comparedAt, null)
})

test('failed source is unknown and previous complete generation is recoverable, cancellation is atomic', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  const readers = sources()
  const service = new ComparisonService(db, readers)
  const run = (action: InternalAction) => service.run(action, signal, quiet)
  const ok = await run({ kind: 'connect', provider: 'spotify' })
  const original = readers.spotify
  readers.spotify = async () => {
    throw new Error('sensitive detail')
  }
  const partial = await run({ kind: 'refresh' })
  assert.equal(partial.previousAt, ok.comparedAt)
  assert.equal(partial.counts.localOnly, null)
  assert.equal(partial.counts.noSpotify, null)
  assert.equal(JSON.stringify(partial).includes('sensitive'), false)
  assert.equal(service.report(partial.revision).detail(partial.revision, 0).cells.spotify, 'unread')
  const previous = service.status(true)
  assert.deepEqual(previous.counts, ok.counts)
  await assert.rejects(run({ kind: 'decide', index: 0, revision: previous.revision, same: true }))
  const ctl = new AbortController()
  readers.spotify = async () => {
    ctl.abort()
    return []
  }
  await assert.rejects(service.run({ kind: 'refresh' }, ctl.signal, quiet))
  assert.equal(service.status().revision, partial.revision)
  readers.spotify = original
  readers.local = async () => {
    throw new Error('unavailable')
  }
  const offline = await run({ kind: 'refresh' })
  assert.equal(offline.counts.missing, null)
  assert.equal(offline.counts.localOnly, null)
  assert.equal(offline.previousAt, ok.comparedAt)
  await run({ kind: 'disconnect', provider: 'spotify' })
  assert.throws(() => service.status(true))
})

test('official export shapes go through the actual helper, bad replacements keep the old generation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crate-exports-'))
  const db = new Database(':memory:')
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const json = join(dir, 'YourLibrary.json')
  const xml = join(dir, 'Library.xml')
  writeFileSync(
    json,
    JSON.stringify({
      tracks: [{ uri: 'spotify:track:synthetic', track: 'Faro', artist: 'Iris Vidal', album: 'Puerto' }],
    }),
  )
  writeFileSync(
    xml,
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>Tracks</key><dict><key>11</key><dict><key>Name</key><string>Faro</string>
    <key>Artist</key><string>Iris Vidal</string><key>Total Time</key><integer>200000</integer></dict></dict>
    <key>Playlists</key><array><dict><key>Master</key><true/></dict></array></dict></plist>`,
  )
  const service = new ComparisonService(db, { ...sources(), direct: { apple: false, spotify: false } })
  const run = (action: InternalAction) => service.run(action, signal, quiet)
  const sp = await run({ kind: 'import', file: json, provider: 'spotify' })
  assert.equal(sp.counts.review, 1)
  const both = await run({ kind: 'import', file: xml, provider: 'apple' })
  assert.equal(both.counts.review, 1)
  assert.equal(both.counts.localOnly, 1)
  assert.ok(!JSON.stringify(db.prepare('SELECT body FROM reports').all()).includes(dir))
  await assert.rejects(run({ kind: 'import', file: json, provider: 'apple' }))
  assert.equal(service.status().revision, both.revision)
})

test('only indexed local library files are read, no writes in crate.db, no absent verdict after unmount', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crate-sources-'))
  const db = new Database(':memory:')
  const cache = new Database(':memory:')
  t.after(() => {
    db.close()
    cache.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const directory = new URL('../db/migrations/', import.meta.url)
  const migrations = buildMigrationCatalog(
    Object.fromEntries(
      readdirSync(directory)
        .filter(n => n.endsWith('.sql'))
        .map(name => ['./migrations/' + name, readFileSync(new URL(name, directory), 'utf8')]),
    ),
  )
  applyMigrationPlan(db, planMigrations(migrations, 0))
  const file = join(dir, 'demo.flac')
  // Metadata-only FLAC, with no audio frames or external fixtures.
  const info = Buffer.alloc(34)
  info.writeUInt16BE(4096, 0)
  info.writeUInt16BE(4096, 2)
  info.writeUInt32BE(0x0ac442f0, 10)
  const field = Buffer.from('ISRC=ar-aaa-27-00001')
  const comment = Buffer.alloc(12)
  comment.writeUInt32LE(1, 4)
  comment.writeUInt32LE(field.length, 8)
  const original = Buffer.concat([
    Buffer.from('fLaC'),
    Buffer.from([0, 0, 0, 34]),
    info,
    Buffer.from([132, 0, 0, comment.length + field.length]),
    comment,
    field,
  ])
  writeFileSync(file, original)
  assert.deepEqual((await readTrackMetadata(file, { artwork: false })).isrcs, ['ARAAA2700001'])
  db.prepare("INSERT INTO folders (name,path,date_added,date_updated) VALUES ('Test',?,'a','b')").run(dir)
  db.prepare(
    "INSERT INTO folders (name,path,date_added,date_updated,role,backup_source_folder_id) VALUES ('Backup',?,'a','b','backup',1)",
  ).run(join(dir, 'unmounted'))
  db.prepare(
    `INSERT INTO tracks(path,filename,title,artist,album,duration,format,folder_id,date_added,extended_metadata)
    VALUES (?,'demo.flac','Faro','Iris Vidal','Puerto',200,'FLAC',1,'a',?)`,
  ).run(file, JSON.stringify({ musicbrainzRecordingId: 'older-import' }))
  db.pragma('query_only=ON')
  const { items, verify } = await readLocal(db, cache, signal, quiet)
  await verify()
  assert.deepEqual(items[0].isrcs, ['ARAAA2700001'])
  assert.deepEqual(cache.prepare('SELECT codes FROM local_codes').get(), { codes: '["ARAAA2700001"]' })
  assert.deepEqual(readFileSync(file), original)
  assert.ok(!JSON.stringify(items).includes(dir))
  db.pragma('query_only=OFF')
  db.prepare(
    "INSERT INTO library_scan_runs(folder_id,reason,status,started_at) VALUES(1,'manual','running','2027-01-01')",
  ).run()
  await assert.rejects(verify(), /cambió/)
  await assert.rejects(readLocal(db, cache, signal, quiet), /escaneo/)
  db.exec("UPDATE library_scan_runs SET status='failed'")
  await assert.rejects(readLocal(db, cache, signal, quiet), /falló/)
  db.exec("UPDATE library_scan_runs SET status='completed'")
  rmSync(file)
  await assert.rejects(readLocal(db, cache, signal, quiet), /acceso/)
})

test('a late library change prevents publication and leaves the last result intact', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  const readers = sources()
  const service = new ComparisonService(db, readers)
  const initial = await service.run({ kind: 'connect', provider: 'spotify' }, signal, quiet)
  readers.local = async () => ({
    items: [],
    verify: async () => {
      throw new Error('late change')
    },
  })
  await assert.rejects(service.run({ kind: 'refresh' }, signal, quiet), /late change/)
  assert.equal(service.status().revision, initial.revision)
  assert.deepEqual(new ComparisonService(db, readers).status().counts, initial.counts)
})

test('the same source cannot run twice or overwrite a successful read with a late response', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  let resume!: () => void
  const pending = new Promise<void>(resolve => {
    resume = resolve
  })
  const readers = sources()
  readers.spotify = async () => {
    await pending
    return [track('Faro', 's1')]
  }
  const service = new ComparisonService(db, readers)
  const ctl = new AbortController()
  const first = service.run({ kind: 'connect', provider: 'spotify' }, ctl.signal, quiet)
  await assert.rejects(service.run({ kind: 'refresh' }, signal, quiet), /en curso/)
  ctl.abort()
  resume()
  await assert.rejects(first)
  assert.equal(service.status().sources.length, 1)
})

test('disconnect purges the selected library even if native matching becomes unavailable', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  const readers = sources()
  const service = new ComparisonService(db, readers)
  await service.run({ kind: 'connect', provider: 'spotify' }, signal, quiet)
  await service.run({ kind: 'connect', provider: 'apple' }, signal, quiet)
  readers.native.match = async () => {
    throw new Error('unavailable')
  }
  const state = await service.run({ kind: 'disconnect', provider: 'apple' }, signal, quiet)
  assert.equal(state.sources.length, 2)
  assert.equal(state.counts.all, 0)
  assert.equal(state.counts.localOnly, null)
  assert.equal(state.previousAt, null)
  assert.ok(!JSON.stringify(db.prepare('SELECT body FROM reports').all()).includes('En vivo'))
})
