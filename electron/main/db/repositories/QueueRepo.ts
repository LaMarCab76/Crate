import type { Database as BetterSqliteDatabase } from 'better-sqlite3'
import type { DbQueueEntry } from '@shared/types/db'

export interface QueueSnapshot {
  trackIds: number[]
  currentIndex: number
  shuffle: boolean
  repeat: 'off' | 'all' | 'one'
}

// Thin wrapper around better-sqlite3's multi-statement runner. Kept as a
// separate function so we can swap the underlying implementation later
// (e.g. add logging or metrics) without touching call sites.
function runMultiStatement(db: BetterSqliteDatabase, sql: string): void {
  db.exec(sql)
}

function sameTrackOrder(existing: readonly number[], next: readonly number[]): boolean {
  if (existing.length !== next.length) return false
  for (let i = 0; i < existing.length; i++) {
    if (existing[i] !== next[i]) return false
  }
  return true
}

export class QueueRepo {
  private stmtClear
  private stmtAll
  private stmtTrackIds
  private stmtInsert
  private stmtCurrentMeta
  private stmtSetCurrentMeta
  private txSave: (
    ids: number[],
    currentIndex: number,
    shuffle: boolean,
    repeat: 'off' | 'all' | 'one',
  ) => void

  constructor(db: BetterSqliteDatabase) {
    this.stmtClear = db.prepare(`DELETE FROM queue`)
    this.stmtAll = db.prepare<unknown[], DbQueueEntry>(`
      SELECT * FROM queue ORDER BY position ASC
    `)
    this.stmtTrackIds = db.prepare<unknown[], number>(`
      SELECT track_id FROM queue ORDER BY position ASC
    `).pluck()
    this.stmtInsert = db.prepare(`
      INSERT INTO queue (track_id, position) VALUES (?, ?)
    `)

    // Tiny key-value table for app-wide metadata such as the current queue
    // pointer. Created lazily so we don't need yet another migration.
    runMultiStatement(db, `
      CREATE TABLE IF NOT EXISTS app_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `)
    this.stmtCurrentMeta = db.prepare<[string], { value: string }>(`
      SELECT value FROM app_meta WHERE key = ?
    `)
    this.stmtSetCurrentMeta = db.prepare(`
      INSERT INTO app_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `)
    this.txSave = db.transaction((
      ids: number[],
      currentIndex: number,
      shuffle: boolean,
      repeat: 'off' | 'all' | 'one',
    ) => {
      const existing = this.stmtTrackIds.all()
      if (!sameTrackOrder(existing, ids)) {
        this.stmtClear.run()
        for (let i = 0; i < ids.length; i++) {
          this.stmtInsert.run(ids[i], i)
        }
      }
      this.stmtSetCurrentMeta.run('queue.currentIndex', String(currentIndex))
      this.stmtSetCurrentMeta.run('queue.shuffle', shuffle ? '1' : '0')
      this.stmtSetCurrentMeta.run('queue.repeat', repeat)
    })
  }

  save(trackIds: number[], currentIndex: number, shuffle: boolean, repeat: 'off' | 'all' | 'one'): void {
    this.txSave(trackIds, currentIndex, shuffle, repeat)
  }

  load(): QueueSnapshot {
    const rows = this.stmtAll.all()
    const meta = this.stmtCurrentMeta.get('queue.currentIndex')
    const shuffleMeta = this.stmtCurrentMeta.get('queue.shuffle')
    const repeatMeta = this.stmtCurrentMeta.get('queue.repeat')
    const repeat = repeatMeta?.value === 'all' || repeatMeta?.value === 'one' ? repeatMeta.value : 'off'
    return {
      trackIds: rows.map(r => r.track_id),
      currentIndex: meta ? parseInt(meta.value, 10) || 0 : 0,
      shuffle: shuffleMeta?.value === '1',
      repeat,
    }
  }
}
