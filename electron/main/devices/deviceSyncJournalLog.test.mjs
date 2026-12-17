import { strict as assert } from 'node:assert'
import { access, appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  appendSyncJournalEvents,
  applySyncJournalEventsText,
  journalEventsPath,
  removeSyncJournalEvents,
  replaySyncJournalEventsFile,
} from './deviceSyncJournalLog.ts'

function baseJournal(overrides = {}) {
  return {
    status: 'running',
    phase: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    eventsEpoch: 'epoch-1',
    actions: [
      {
        id: 'act-1',
        kind: 'copy_pc_to_device',
        relativePath: 'Artist/Album/01.flac',
        sourcePath: '/pc/01.flac',
        destinationPath: '/dev/01.flac',
        status: 'pending',
      },
      {
        id: 'act-2',
        kind: 'delete_device',
        relativePath: 'Artist/Album/02.flac',
        sourcePath: '/dev/02.flac',
        destinationPath: null,
        status: 'pending',
      },
    ],
    artwork: [
      {
        id: 'artwork:artist/album/03.flac',
        kind: 'optimize_artwork',
        relativePath: 'Artist/Album/03.flac',
        sourcePath: '/dev/03.flac',
        destinationPath: '/dev/03.flac',
        status: 'pending',
      },
    ],
    ...overrides,
  }
}

test('appends and replays action, inline artwork, failure, and import events identically', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-journal-log-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const journalPath = join(dir, 'sync-run1.yaml')

  await appendSyncJournalEvents(journalPath, [
    {
      type: 'step_running',
      epoch: 'epoch-1',
      list: 'actions',
      stepId: 'act-1',
      phase: 'copying',
      updatedAt: '2026-01-01T00:00:01.000Z',
    },
  ])
  await appendSyncJournalEvents(journalPath, [
    {
      type: 'artwork_upsert_completed',
      epoch: 'epoch-1',
      stepId: 'artwork:artist/album/01.flac',
      relativePath: 'Artist/Album/01.flac',
      sourcePath: '/dev/01.flac',
      destinationPath: '/dev/01.flac',
      outcome: 'optimized',
      completedAt: '2026-01-01T00:00:02.000Z',
      bytesSaved: 54_321,
    },
    {
      type: 'step_completed',
      epoch: 'epoch-1',
      list: 'actions',
      stepId: 'act-1',
      outcome: 'applied',
      completedAt: '2026-01-01T00:00:02.000Z',
    },
  ])
  await appendSyncJournalEvents(journalPath, [
    {
      type: 'step_running',
      epoch: 'epoch-1',
      list: 'actions',
      stepId: 'act-2',
      phase: 'deleting',
      updatedAt: '2026-01-01T00:00:03.000Z',
    },
    {
      type: 'step_failed',
      epoch: 'epoch-1',
      list: 'actions',
      stepId: 'act-2',
      error: 'EIO: device disconnected',
      completedAt: '2026-01-01T00:00:04.000Z',
    },
    {
      type: 'step_completed',
      epoch: 'epoch-1',
      list: 'artwork',
      stepId: 'artwork:artist/album/03.flac',
      outcome: 'skipped',
      completedAt: '2026-01-01T00:00:05.000Z',
    },
    {
      type: 'pc_target_imported',
      epoch: 'epoch-1',
      updatedAt: '2026-01-01T00:00:06.000Z',
    },
  ])

  const journal = baseJournal()
  const applied = await replaySyncJournalEventsFile(journalPath, journal)

  assert.equal(applied, 7)
  assert.equal(journal.status, 'failed')
  assert.equal(journal.phase, 'deleting')
  assert.equal(journal.updatedAt, '2026-01-01T00:00:06.000Z')
  assert.equal(journal.pcTargetImported, true)
  assert.equal(journal.actions[0].status, 'completed')
  assert.equal(journal.actions[0].outcome, 'applied')
  assert.equal(journal.actions[0].startedAt, '2026-01-01T00:00:01.000Z')
  assert.equal(journal.actions[0].completedAt, '2026-01-01T00:00:02.000Z')
  assert.equal(journal.actions[1].status, 'failed')
  assert.equal(journal.actions[1].error, 'EIO: device disconnected')
  assert.equal(journal.artwork.length, 2)
  assert.equal(journal.artwork[0].status, 'completed')
  assert.equal(journal.artwork[0].outcome, 'skipped')
  assert.equal(journal.artwork[1].id, 'artwork:artist/album/01.flac')
  assert.equal(journal.artwork[1].outcome, 'optimized')
  assert.equal(journal.artwork[1].bytesSaved, 54_321)

  await removeSyncJournalEvents(journalPath)
  await assert.rejects(access(journalEventsPath(journalPath)), err => err.code === 'ENOENT')
})

test('tolerates truncated trailing JSON line from a crash mid-append', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-journal-crash-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const journalPath = join(dir, 'sync-crash.yaml')

  await appendSyncJournalEvents(journalPath, [
    {
      type: 'step_running',
      epoch: 'epoch-1',
      list: 'actions',
      stepId: 'act-1',
      phase: 'copying',
      updatedAt: '2026-01-01T00:00:01.000Z',
    },
  ])
  await appendFile(journalEventsPath(journalPath), '{"type":"step_completed","epoch":"epoch-1","stepId":', 'utf8')

  const malformed = []
  const journal = baseJournal()
  const applied = await replaySyncJournalEventsFile(journalPath, journal, {
    onMalformedLine: lineNumber => malformed.push(lineNumber),
  })

  assert.equal(applied, 1)
  assert.deepEqual(malformed, [2])
  assert.equal(journal.actions[0].status, 'running')
  assert.equal(journal.phase, 'copying')
})

test('ignores stale events from a previous epoch after compaction or resume', () => {
  const journal = baseJournal({ eventsEpoch: 'epoch-2' })
  const text = [
    JSON.stringify({
      type: 'step_completed',
      epoch: 'epoch-1',
      list: 'actions',
      stepId: 'act-1',
      outcome: 'applied',
      completedAt: '2026-01-01T00:00:01.000Z',
    }),
    JSON.stringify({
      type: 'step_running',
      epoch: 'epoch-2',
      list: 'actions',
      stepId: 'act-2',
      phase: 'deleting',
      updatedAt: '2026-01-01T00:00:02.000Z',
    }),
  ].join('\n')

  const applied = applySyncJournalEventsText(journal, text)
  assert.equal(applied, 1)
  assert.equal(journal.actions[0].status, 'pending')
  assert.equal(journal.actions[1].status, 'running')
  assert.equal(journal.phase, 'deleting')
})

test('missing events file is a clean no-op', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-journal-missing-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const journal = baseJournal()
  assert.equal(await replaySyncJournalEventsFile(join(dir, 'sync-none.yaml'), journal), 0)
  assert.equal(journal.actions[0].status, 'pending')
})
