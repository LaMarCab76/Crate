import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { applyMigrationPlan, buildMigrationCatalog, planMigrations } from './migrationCore.ts'
import { AlbumRepo } from './repositories/AlbumRepo.ts'
import { EntityTracksRepo } from './repositories/EntityTracksRepo.ts'
import { FolderRepo } from './repositories/FolderRepo.ts'
import { LibraryScanLogRepo } from './repositories/LibraryScanLogRepo.ts'
import { PlaylistRepo } from './repositories/PlaylistRepo.ts'
import { QueueRepo } from './repositories/QueueRepo.ts'
import { TrackRepo } from './repositories/TrackRepo.ts'

function realCatalog() {
  const directory = new URL('./migrations/', import.meta.url)
  return buildMigrationCatalog(Object.fromEntries(
    readdirSync(directory)
      .filter(name => name.endsWith('.sql'))
      .map(name => [`./migrations/${name}`, readFileSync(new URL(name, directory), 'utf8')]),
  ))
}

function migratedDatabase(upToVersion?: number): Database.Database {
  const db = new Database(':memory:')
  const catalog = realCatalog()
  const slice = upToVersion ? catalog.slice(0, upToVersion) : catalog
  db.pragma('foreign_keys = ON')
  applyMigrationPlan(db, planMigrations(slice, 0))
  return db
}

function insertArtist(db: Database.Database, name: string, now = '2026-10-01T00:00:00.000Z'): number {
  const norm = name.toLowerCase()
  return Number(db.prepare(`
    INSERT INTO artists (name, normalized_name, sort_name, date_added) VALUES (?, ?, ?, ?)
  `).run(name, norm, norm, now).lastInsertRowid)
}

function insertGenre(db: Database.Database, name: string, now = '2026-10-01T00:00:00.000Z'): number {
  const norm = name.toLowerCase()
  return Number(db.prepare(`
    INSERT INTO genres (name, normalized_name, sort_name, date_added) VALUES (?, ?, ?, ?)
  `).run(name, norm, norm, now).lastInsertRowid)
}

function totalChanges(db: Database.Database): number {
  return (db.prepare(`SELECT total_changes() AS c`).get() as { c: number }).c
}

function insertTrackRow(
  db: Database.Database,
  overrides: {
    path: string
    folderId: number
    title?: string
    artist?: string
    album?: string
    albumArtist?: string | null
    genre?: string
    composer?: string
    duration?: number
    dateAdded?: string
    albumId?: number | null
    artistId?: number | null
    genreId?: number | null
    artworkData?: Buffer | null
  },
): number {
  return Number(db.prepare(`
    INSERT INTO tracks (
      path, filename, title, artist, album, album_artist, genre, composer,
      duration, format, folder_id, date_added, album_id, artist_id, genre_id, artwork_data
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'FLAC', ?, ?, ?, ?, ?, ?)
  `).run(
    overrides.path,
    overrides.path.split('/').pop() ?? 'track.flac',
    overrides.title ?? 'Song',
    overrides.artist ?? 'Artist',
    overrides.album ?? 'Album',
    overrides.albumArtist ?? null,
    overrides.genre ?? '',
    overrides.composer ?? '',
    overrides.duration ?? 180,
    overrides.folderId,
    overrides.dateAdded ?? '2026-10-01T00:00:00.000Z',
    overrides.albumId ?? null,
    overrides.artistId ?? null,
    overrides.genreId ?? null,
    overrides.artworkData ?? null,
  ).lastInsertRowid)
}

test('0032 creates required indexes, drops strictly redundant ones, and query plans use new indexes', () => {
  const db = migratedDatabase()
  try {
    const existingIndexes = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>)
        .map(row => row.name),
    )

    for (const required of [
      'idx_tracks_folder',
      'idx_tracks_date_added',
      'idx_library_scan_events_occurred',
      'idx_duplicate_candidates_high',
    ]) {
      assert.ok(existingIndexes.has(required), `expected index ${required} to exist`)
    }

    for (const dropped of [
      'idx_albums_normalized',
      'idx_artists_normalized',
      'idx_genres_normalized',
      'idx_playlist_tracks_playlist',
      'idx_playlist_tracks_position',
      'idx_queue_position',
      'idx_song_features_track',
      'idx_device_libraries_device',
    ]) {
      assert.ok(!existingIndexes.has(dropped), `expected redundant index ${dropped} to be dropped`)
    }

    const planOf = (sql: string, ...params: unknown[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
        .map(row => row.detail)
        .join(' | ')

    assert.match(planOf(`SELECT id FROM tracks WHERE folder_id = ?`, 1), /idx_tracks_folder/)
    assert.match(
      planOf(`SELECT id FROM tracks WHERE (date_added, id) < (?, ?) ORDER BY date_added DESC, id DESC LIMIT ?`, '2026-01-01', 10, 20),
      /SEARCH tracks USING .*idx_tracks_date_added/,
    )
    assert.match(
      planOf(`SELECT id FROM library_scan_events ORDER BY occurred_at DESC LIMIT ?`, 20),
      /idx_library_scan_events_occurred/,
    )
    assert.match(
      planOf(`SELECT id FROM duplicate_candidates WHERE track_high_id = ?`, 1),
      /idx_duplicate_candidates_high/,
    )
  } finally {
    db.close()
  }
})

test('0032 scopes all 5 FTS5 update triggers to indexed text columns and keeps FTS5 integrity intact', () => {
  const db = migratedDatabase()
  try {
    const now = '2026-10-01T00:00:00.000Z'
    const folderId = new FolderRepo(db).add('/music/fts', 'FTS').id
    const album = new AlbumRepo(db).getOrCreate('Original Album', 'Original Artist', '2020')
    const artistId = insertArtist(db, 'Original Artist', now)
    const genreId = insertGenre(db, 'Post-Rock', now)
    const playlist = new PlaylistRepo(db).create('Late Night', 'Ambient mixes')
    const trackId = insertTrackRow(db, {
      path: '/music/fts/01.flac',
      folderId,
      title: 'Starlight',
      artist: 'Original Artist',
      album: 'Original Album',
      albumArtist: 'Original Artist',
      genre: 'Post-Rock',
      composer: 'Writer',
      albumId: album.id,
      artistId,
      genreId,
    })

    // Non-indexed updates must NOT trigger FTS5 delete+reinsert (total_changes delta === 1).
    let before = totalChanges(db)
    db.prepare(`UPDATE tracks SET play_count = play_count + 1, is_favorite = 1, state_updated_at = 12345 WHERE id = ?`).run(trackId)
    assert.equal(totalChanges(db) - before, 1, 'tracks non-indexed update should not touch tracks_fts')

    before = totalChanges(db)
    db.prepare(`UPDATE albums SET is_favorite = 1, state_updated_at = 12345 WHERE id = ?`).run(album.id)
    assert.equal(totalChanges(db) - before, 1, 'albums non-indexed update should not touch albums_fts')

    before = totalChanges(db)
    db.prepare(`UPDATE artists SET is_favorite = 1, state_updated_at = 12345 WHERE id = ?`).run(artistId)
    assert.equal(totalChanges(db) - before, 1, 'artists non-indexed update should not touch artists_fts')

    before = totalChanges(db)
    db.prepare(`UPDATE genres SET style = 'Instrumental' WHERE id = ?`).run(genreId)
    assert.equal(totalChanges(db) - before, 1, 'genres non-indexed update should not touch genres_fts')

    before = totalChanges(db)
    db.prepare(`UPDATE playlists SET play_count = 3, is_favorite = 1, modified_date = ? WHERE id = ?`).run(now, playlist.id)
    assert.equal(totalChanges(db) - before, 1, 'playlists non-indexed update should not touch playlists_fts')

    // Indexed column updates MUST update FTS5 search results cleanly.
    db.prepare(`UPDATE tracks SET title = 'Moonbeam' WHERE id = ?`).run(trackId)
    assert.equal(db.prepare(`SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'Starlight'`).all().length, 0)
    assert.equal(db.prepare(`SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'Moonbeam'`).all().length, 1)

    db.prepare(`UPDATE albums SET title = 'Renamed Record', normalized_name = 'renamed record' WHERE id = ?`).run(album.id)
    assert.equal(db.prepare(`SELECT rowid FROM albums_fts WHERE albums_fts MATCH '"Original" "Album"'`).all().length, 0)
    assert.equal(db.prepare(`SELECT rowid FROM albums_fts WHERE albums_fts MATCH '"Renamed" "Record"'`).all().length, 1)

    db.prepare(`UPDATE artists SET name = 'Renamed Act', normalized_name = 'renamed act' WHERE id = ?`).run(artistId)
    assert.equal(db.prepare(`SELECT rowid FROM artists_fts WHERE artists_fts MATCH '"Original"'`).all().length, 0)
    assert.equal(db.prepare(`SELECT rowid FROM artists_fts WHERE artists_fts MATCH '"Renamed"'`).all().length, 1)

    db.prepare(`UPDATE genres SET name = 'Shoegaze', normalized_name = 'shoegaze' WHERE id = ?`).run(genreId)
    assert.equal(db.prepare(`SELECT rowid FROM genres_fts WHERE genres_fts MATCH 'Post'`).all().length, 0)
    assert.equal(db.prepare(`SELECT rowid FROM genres_fts WHERE genres_fts MATCH 'Shoegaze'`).all().length, 1)

    db.prepare(`UPDATE playlists SET description = 'Dreamy synthwave' WHERE id = ?`).run(playlist.id)
    assert.equal(db.prepare(`SELECT rowid FROM playlists_fts WHERE playlists_fts MATCH 'Ambient'`).all().length, 0)
    assert.equal(db.prepare(`SELECT rowid FROM playlists_fts WHERE playlists_fts MATCH 'synthwave'`).all().length, 1)

    // Delete rows and run SQLite FTS5 integrity-check on all 5 virtual tables.
    db.prepare(`DELETE FROM tracks WHERE id = ?`).run(trackId)
    db.prepare(`DELETE FROM playlists WHERE id = ?`).run(playlist.id)
    for (const fts of ['tracks_fts', 'albums_fts', 'artists_fts', 'genres_fts', 'playlists_fts']) {
      db.exec(`INSERT INTO ${fts}(${fts}) VALUES('integrity-check');`)
    }
  } finally {
    db.close()
  }
})

test('0032 incremental folder, album, artist, and genre stats triggers match exact counts across all transitions', () => {
  const db = migratedDatabase(31)
  try {
    const folders = new FolderRepo(db)
    const albums = new AlbumRepo(db)
    const getArtist = (id: number) =>
      db.prepare<[number], { track_count: number; album_count: number }>(`SELECT track_count, album_count FROM artists WHERE id = ?`).get(id)
    const getGenre = (id: number) =>
      db.prepare<[number], { track_count: number }>(`SELECT track_count FROM genres WHERE id = ?`).get(id)

    const f1 = folders.add('/music/f1', 'F1')
    const f2 = folders.add('/music/f2', 'F2')
    const a1 = albums.getOrCreate('Album One', 'Act A', '2020')
    const a2 = albums.getOrCreate('Album Two', 'Act A', '2021')
    const ar1 = insertArtist(db, 'Act A')
    const ar2 = insertArtist(db, 'Act B')
    const g1 = insertGenre(db, 'Rock')
    const g2 = insertGenre(db, 'Jazz')

    const t1 = insertTrackRow(db, { path: '/music/f1/1.flac', folderId: f1.id, duration: 100, albumId: a1.id, artistId: ar1, genreId: g1 })
    // Corrupt denormalized counters prior to 0032 to verify migration reconciliation.
    db.prepare(`UPDATE folders SET track_count = 99 WHERE id = ?`).run(f1.id)
    db.prepare(`UPDATE albums SET track_count = 99, total_duration = 999 WHERE id = ?`).run(a1.id)
    db.prepare(`UPDATE artists SET track_count = 99, album_count = 99 WHERE id = ?`).run(ar1)
    db.prepare(`UPDATE genres SET track_count = 99 WHERE id = ?`).run(g1)

    applyMigrationPlan(db, planMigrations(realCatalog(), 31))

    assert.equal(folders.getById(f1.id)?.track_count, 1)
    assert.deepEqual(
      { track_count: albums.getById(a1.id)?.track_count, total_duration: albums.getById(a1.id)?.total_duration },
      { track_count: 1, total_duration: 100 },
    )
    assert.deepEqual(getArtist(ar1), { track_count: 1, album_count: 1 })
    assert.equal(getGenre(g1)?.track_count, 1)

    // Second track on same album + artist: artist album_count stays 1.
    const t2 = insertTrackRow(db, { path: '/music/f1/2.flac', folderId: f1.id, duration: 150.5, albumId: a1.id, artistId: ar1, genreId: g1 })
    assert.equal(folders.getById(f1.id)?.track_count, 2)
    assert.equal(albums.getById(a1.id)?.track_count, 2)
    assert.equal(albums.getById(a1.id)?.total_duration, 250.5)
    assert.equal(getArtist(ar1)?.track_count, 2)
    assert.equal(getArtist(ar1)?.album_count, 1)

    // Third track with NULL album_id: artist track_count -> 3, album_count stays 1.
    const t3 = insertTrackRow(db, { path: '/music/f1/3.flac', folderId: f1.id, duration: 50, albumId: null, artistId: ar1, genreId: g2 })
    assert.equal(getArtist(ar1)?.track_count, 3)
    assert.equal(getArtist(ar1)?.album_count, 1)

    // Duration-only edit on t1: album total_duration updates without changing track_count.
    db.prepare(`UPDATE tracks SET duration = 120 WHERE id = ?`).run(t1)
    assert.equal(albums.getById(a1.id)?.track_count, 2)
    assert.equal(albums.getById(a1.id)?.total_duration, 270.5)

    // Move t2 to a2 (same artist): ar1 now spans a1 and a2 -> album_count = 2.
    db.prepare(`UPDATE tracks SET album_id = ?, folder_id = ? WHERE id = ?`).run(a2.id, f2.id, t2)
    assert.equal(folders.getById(f1.id)?.track_count, 2)
    assert.equal(folders.getById(f2.id)?.track_count, 1)
    assert.equal(albums.getById(a1.id)?.track_count, 1)
    assert.equal(albums.getById(a1.id)?.total_duration, 120)
    assert.equal(albums.getById(a2.id)?.track_count, 1)
    assert.equal(albums.getById(a2.id)?.total_duration, 150.5)
    assert.equal(getArtist(ar1)?.track_count, 3)
    assert.equal(getArtist(ar1)?.album_count, 2)

    // Move t1 from a1 to a2 too: a1 becomes orphaned and deleted; ar1 album_count drops back to 1.
    db.prepare(`UPDATE tracks SET album_id = ? WHERE id = ?`).run(a2.id, t1)
    assert.equal(albums.getById(a1.id), undefined)
    assert.equal(albums.getById(a2.id)?.track_count, 2)
    assert.equal(albums.getById(a2.id)?.total_duration, 270.5)
    assert.equal(getArtist(ar1)?.album_count, 1)

    // Move t2 from ar1 to ar2 and g1 to g2.
    db.prepare(`UPDATE tracks SET artist_id = ?, genre_id = ? WHERE id = ?`).run(ar2, g2, t2)
    assert.equal(getArtist(ar1)?.track_count, 2)
    assert.equal(getArtist(ar1)?.album_count, 1)
    assert.equal(getArtist(ar2)?.track_count, 1)
    assert.equal(getArtist(ar2)?.album_count, 1)
    assert.equal(getGenre(g1)?.track_count, 1)
    assert.equal(getGenre(g2)?.track_count, 2)

    // Multi-row delete of remaining f1 tracks (t1, t3): g1 and ar1 are orphaned and cleaned up.
    db.prepare(`DELETE FROM tracks WHERE folder_id = ?`).run(f1.id)
    assert.equal(folders.getById(f1.id)?.track_count, 0)
    assert.equal(getArtist(ar1), undefined)
    assert.equal(getGenre(g1), undefined)
    assert.equal(albums.getById(a2.id)?.track_count, 1)
    assert.equal(albums.getById(a2.id)?.total_duration, 150.5)
    assert.equal(getGenre(g2)?.track_count, 1)

    // Delete final track t2: a2, ar2, g2 cleaned up and f2 track_count = 0.
    db.prepare(`DELETE FROM tracks WHERE id = ?`).run(t2)
    assert.equal(folders.getById(f2.id)?.track_count, 0)
    assert.equal(albums.getById(a2.id), undefined)
    assert.equal(getArtist(ar2), undefined)
    assert.equal(getGenre(g2), undefined)
  } finally {
    db.close()
  }
})

test('0032 playlist metrics triggers handle insert, direct/cascade/nested delete, move, replace, duration edit, and skip position-only reorders', () => {
  const db = migratedDatabase()
  try {
    const folders = new FolderRepo(db)
    const playlists = new PlaylistRepo(db)
    const f1 = folders.add('/music/pl1', 'PL1')
    const f2 = folders.add('/music/pl2', 'PL2')
    const t1 = insertTrackRow(db, { path: '/music/pl1/1.flac', folderId: f1.id, duration: 60.5 })
    const t2 = insertTrackRow(db, { path: '/music/pl1/2.flac', folderId: f1.id, duration: 120 })
    const t3 = insertTrackRow(db, { path: '/music/pl2/3.flac', folderId: f2.id, duration: 30 })

    const p1 = playlists.create('One', null)
    const p2 = playlists.create('Two', null)

    // Duplicate t1 in p1 plus t2 and t3.
    playlists.addTracks(p1.id, [t1, t1, t2, t3])
    assert.equal(playlists.getById(p1.id)?.track_count, 4)
    assert.equal(playlists.getById(p1.id)?.total_duration, 271)

    // Position-only reorder must NOT trigger metric recomputation or touch playlists row.
    db.prepare(`UPDATE playlists SET modified_date = 'fixed' WHERE id = ?`).run(p1.id)
    const beforeReorder = totalChanges(db)
    db.prepare(`UPDATE playlist_tracks SET position = 99 WHERE playlist_id = ? AND position = 0`).run(p1.id)
    assert.equal(totalChanges(db) - beforeReorder, 1)
    assert.equal(playlists.getById(p1.id)?.modified_date, 'fixed')

    // Move one entry (t3) from p1 to p2.
    db.prepare(`UPDATE playlist_tracks SET playlist_id = ? WHERE playlist_id = ? AND track_id = ?`).run(p2.id, p1.id, t3)
    assert.equal(playlists.getById(p1.id)?.track_count, 3)
    assert.equal(playlists.getById(p1.id)?.total_duration, 241)
    assert.equal(playlists.getById(p2.id)?.track_count, 1)
    assert.equal(playlists.getById(p2.id)?.total_duration, 30)

    // Update duration on t1 (appears twice in p1 -> +20 total).
    db.prepare(`UPDATE tracks SET duration = 70.5 WHERE id = ?`).run(t1)
    assert.equal(playlists.getById(p1.id)?.total_duration, 261)

    // Replace track_id in p2 from t3 (30s) to t2 (120s).
    db.prepare(`UPDATE playlist_tracks SET track_id = ? WHERE playlist_id = ? AND track_id = ?`).run(t2, p2.id, t3)
    assert.equal(playlists.getById(p2.id)?.track_count, 1)
    assert.equal(playlists.getById(p2.id)?.total_duration, 120)

    // Direct delete of t2 from p2.
    playlists.removeTrack(p2.id, t2)
    assert.equal(playlists.getById(p2.id)?.track_count, 0)
    assert.equal(playlists.getById(p2.id)?.total_duration, 0)

    // Direct delete of t2 from p1, then add t3 to p1 before nested folder delete of f1.
    playlists.removeTrack(p1.id, t2)
    playlists.addTracks(p1.id, [t3])
    assert.equal(playlists.getById(p1.id)?.track_count, 3)
    assert.equal(playlists.getById(p1.id)?.total_duration, 171)

    // Nested FK cascade: deleting folder f1 deletes t1 (both occurrences in p1), leaving only t3 (30s).
    folders.remove(f1.id)
    assert.equal(playlists.getById(p1.id)?.track_count, 1)
    assert.equal(playlists.getById(p1.id)?.total_duration, 30)

    // Direct track delete cascade on t3 empties p1 cleanly.
    db.prepare(`DELETE FROM tracks WHERE id = ?`).run(t3)
    assert.equal(playlists.getById(p1.id)?.track_count, 0)
    assert.equal(playlists.getById(p1.id)?.total_duration, 0)
  } finally {
    db.close()
  }
})

test('AlbumRepo cached NULL-safe lookup, PlaylistRepo batch positions, QueueRepo diff-skip, and LibraryScanLogRepo cached queries', () => {
  const db = migratedDatabase()
  try {
    const folders = new FolderRepo(db)
    const albums = new AlbumRepo(db)
    const playlists = new PlaylistRepo(db)
    const queue = new QueueRepo(db)
    const scanLog = new LibraryScanLogRepo(db)

    // AlbumRepo: all 4 NULL / non-NULL combinations of (album_artist, year).
    const combos: Array<[string | null, string | null]> = [
      [null, null],
      [null, '2020'],
      ['Band', null],
      ['Band', '2020'],
    ]
    const createdIds = new Set<number>()
    for (const [artist, year] of combos) {
      const first = albums.getOrCreate('Self Titled', artist, year)
      const second = albums.getOrCreate('Self Titled', artist, year)
      assert.equal(first.id, second.id)
      createdIds.add(first.id)
    }
    assert.equal(createdIds.size, 4)

    // PlaylistRepo: batch addTracks increments position locally across multiple calls.
    const folder = folders.add('/music/repos', 'Repos')
    const t1 = insertTrackRow(db, { path: '/music/repos/1.flac', folderId: folder.id, duration: 10 })
    const t2 = insertTrackRow(db, { path: '/music/repos/2.flac', folderId: folder.id, duration: 20 })
    const t3 = insertTrackRow(db, { path: '/music/repos/3.flac', folderId: folder.id, duration: 30 })
    const pl = playlists.create('Batch', null)
    playlists.addTracks(pl.id, [])
    playlists.addTracks(pl.id, [t1, t2])
    playlists.addTracks(pl.id, [t3])
    const positions = db.prepare(`SELECT track_id, position FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC`).all(pl.id)
    assert.deepEqual(positions, [
      { track_id: t1, position: 0 },
      { track_id: t2, position: 1 },
      { track_id: t3, position: 2 },
    ])

    // QueueRepo: track writes to `queue` table via audit counters to prove diff-skip works.
    db.exec(`
      CREATE TABLE queue_audit (op TEXT NOT NULL);
      CREATE TRIGGER audit_queue_ins AFTER INSERT ON queue BEGIN INSERT INTO queue_audit VALUES ('ins'); END;
      CREATE TRIGGER audit_queue_del AFTER DELETE ON queue BEGIN INSERT INTO queue_audit VALUES ('del'); END;
    `)
    const auditCount = () => (db.prepare(`SELECT COUNT(*) AS c FROM queue_audit`).get() as { c: number }).c

    queue.save([t1, t2, t3], 0, false, 'off')
    assert.equal(auditCount(), 3)

    // Metadata-only changes must NOT rewrite queue rows.
    queue.save([t1, t2, t3], 2, true, 'all')
    assert.equal(auditCount(), 3)
    assert.deepEqual(queue.load(), {
      trackIds: [t1, t2, t3],
      currentIndex: 2,
      shuffle: true,
      repeat: 'all',
    })

    // Reordered track list DOES rewrite queue rows.
    queue.save([t3, t2, t1], 1, false, 'one')
    assert.equal(auditCount(), 3 + 3 + 3)
    assert.deepEqual(queue.load(), {
      trackIds: [t3, t2, t1],
      currentIndex: 1,
      shuffle: false,
      repeat: 'one',
    })

    // Direct SQL mutation on queue is detected accurately on next save.
    db.prepare(`DELETE FROM queue WHERE track_id = ?`).run(t2)
    queue.save([t3, t2, t1], 0, false, 'off')
    assert.deepEqual(queue.load().trackIds, [t3, t2, t1])

    // LibraryScanLogRepo: runs, events, filtering, and purge.
    const fOther = folders.add('/music/other-log', 'Other')
    const run1 = scanLog.startRun({ folderId: folder.id, reason: 'manual' })
    const run2 = scanLog.startRun({ folderId: fOther.id, reason: 'startup' })
    scanLog.finishRun({ id: run1.id, status: 'completed', added: 2, updated: 0, removed: 0, skipped: 1 })
    scanLog.addEvents([
      { runId: run1.id, folderId: folder.id, type: 'added', path: '/music/repos/1.flac', occurredAt: 1000 },
      { runId: run2.id, folderId: fOther.id, type: 'added', path: '/music/other-log/a.flac', occurredAt: 2000 },
    ])
    assert.equal(scanLog.listRuns(folder.id, 10).length, 1)
    assert.equal(scanLog.listRuns(null, 10).length, 2)
    assert.equal(scanLog.listEvents(folder.id, 10).length, 1)
    assert.equal(scanLog.listEvents(null, 10)[0].occurredAt, 2000)

    db.prepare(`UPDATE library_scan_runs SET started_at = 1 WHERE id = ?`).run(run1.id)
    scanLog.purgeOlderThan(1)
    assert.equal(scanLog.getRun(run1.id), undefined)
    assert.ok(scanLog.getRun(run2.id))
  } finally {
    db.close()
  }
})

test('TrackRepo omits legacy artwork_data BLOB in list queries and supports keyset + offset pagination', () => {
  const db = migratedDatabase()
  try {
    const folders = new FolderRepo(db)
    const albums = new AlbumRepo(db)
    const tracks = new TrackRepo(db)
    const entityTracks = new EntityTracksRepo(db)

    const folder = folders.add('/music/tracks-test', 'Tracks')
    const album = albums.getOrCreate('Keyset Album', 'Artist', '2026')
    const blob = Buffer.from([1, 2, 3, 4, 5])

    const id1 = insertTrackRow(db, {
      path: '/music/tracks-test/1.flac',
      folderId: folder.id,
      albumId: album.id,
      title: 'Alpha',
      dateAdded: '2026-01-01T00:00:00.000Z',
      artworkData: blob,
    })
    const id2 = insertTrackRow(db, {
      path: '/music/tracks-test/2.flac',
      folderId: folder.id,
      albumId: album.id,
      title: 'Beta',
      dateAdded: '2026-01-02T00:00:00.000Z',
      artworkData: blob,
    })
    const id3 = insertTrackRow(db, {
      path: '/music/tracks-test/3.flac',
      folderId: folder.id,
      albumId: album.id,
      title: 'Gamma',
      dateAdded: '2026-01-02T00:00:00.000Z',
      artworkData: blob,
    })
    const id4 = insertTrackRow(db, {
      path: '/music/tracks-test/4.flac',
      folderId: folder.id,
      albumId: album.id,
      title: 'Delta',
      dateAdded: '2026-01-03T00:00:00.000Z',
      artworkData: blob,
    })

    // Single-row lookups preserve legacy artwork_data; list queries project NULL AS artwork_data.
    assert.deepEqual(tracks.getById(id1)?.artwork_data, blob)
    assert.deepEqual(tracks.getByPath('/music/tracks-test/1.flac')?.artwork_data, blob)
    for (const list of [
      tracks.getAll(),
      tracks.getByFolder(folder.id),
      tracks.getByFolderWithAlbum(folder.id),
      entityTracks.getTracksForAlbum(album.id),
    ]) {
      assert.equal(list.length, 4)
      for (const row of list) {
        assert.equal(row.artwork_data, null)
        assert.equal('artwork_data' in row, true)
      }
    }

    // Keyset pagination DESC with duplicate date_added tie-breaking.
    const descPage1 = tracks.getAll({ orderBy: 'date_added_desc', limit: 2 })
    assert.deepEqual(descPage1.map(t => t.id), [id4, id3])
    const descPage2 = tracks.getAll({
      orderBy: 'date_added_desc',
      limit: 2,
      afterDateAdded: descPage1[1].date_added,
      afterId: descPage1[1].id,
    })
    assert.deepEqual(descPage2.map(t => t.id), [id2, id1])
    const descPage3 = tracks.getAll({
      orderBy: 'date_added_desc',
      limit: 2,
      afterDateAdded: descPage2[1].date_added,
      afterId: descPage2[1].id,
    })
    assert.deepEqual(descPage3, [])

    // Keyset pagination ASC with duplicate date_added tie-breaking.
    const ascPage1 = tracks.getAll({ orderBy: 'date_added_asc', limit: 2 })
    assert.deepEqual(ascPage1.map(t => t.id), [id1, id2])
    const ascPage2 = tracks.getAll({
      orderBy: 'date_added_asc',
      limit: 2,
      afterDateAdded: ascPage1[1].date_added,
      afterId: ascPage1[1].id,
    })
    assert.deepEqual(ascPage2.map(t => t.id), [id3, id4])

    // Backwards-compatible limit/offset pagination across orderBy options.
    assert.deepEqual(
      tracks.getAll({ orderBy: 'date_added_desc', limit: 2, offset: 1 }).map(t => t.id),
      [id3, id2],
    )
    assert.deepEqual(
      tracks.getAll({ orderBy: 'title', limit: 2, offset: 1 }).map(t => t.title),
      ['Beta', 'Delta'],
    )
    assert.equal(tracks.count(), 4)
  } finally {
    db.close()
  }
})
