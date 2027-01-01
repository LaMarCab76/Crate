import { randomUUID } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import type { ComparisonProvider, ComparisonRemote, ComparisonStatus } from '../../../shared/types/comparison.ts'
import {
  ComparisonError,
  completeItems,
  describe,
  incomplete,
  messageOf,
  providers,
  remotes,
  stale,
  type Collection,
  type Collections,
  type Decision,
  type InternalAction,
  type Item,
  type Progress,
  type RawSong,
  type Snapshot,
  makeItem,
} from './domain.ts'
import type { NativeComparison } from './native.ts'
import { ComparisonReport } from './report.ts'

export interface Readers {
  native: Pick<NativeComparison, 'match' | 'apple' | 'imported'>
  direct: Record<ComparisonRemote, boolean>
  local(signal: AbortSignal, progress: Progress): Promise<{ items: Item[]; verify: () => Promise<void> }>
  spotify(connection: string, signal: AbortSignal, progress: Progress): Promise<RawSong[]>
}

interface Choice {
  a: string
  b: string
  same: boolean | null
}

function localEmpty(): Collection {
  return {
    provider: 'local',
    mode: 'local',
    enabled: true,
    items: [],
    count: 0,
    namespace: 'library',
    updatedAt: null,
  }
}

function captured(
  provider: ComparisonProvider,
  mode: Collection['mode'],
  namespace: string,
  items: Item[],
): Collection {
  return { provider, mode, namespace, items, count: items.length, updatedAt: Date.now(), enabled: true }
}

function failed(source: Collection, error: unknown): Collection {
  return {
    ...source,
    issue: messageOf(error),
    retryAt: error instanceof ComparisonError ? error.retryAt : undefined,
  }
}

function remoteItems(source: ComparisonRemote, namespace: string, raw: RawSong[]): Item[] {
  const ids = new Set<string>()
  if (!Array.isArray(raw)) throw incomplete()
  return raw.map(track => {
    if (ids.has(track.id)) throw incomplete()
    ids.add(track.id)
    return makeItem(source, namespace, track)
  })
}

function choice(a: string, b: string, same: boolean | null): Choice {
  return a < b ? { a, b, same } : { a: b, b: a, same }
}

// Owns a private database on the comparison utility process. There is no schema
// change in crate.db and no remote item can become a playable track.
export class ComparisonService {
  private db: Database
  private readers: Readers
  private snapshot: Snapshot
  private current: ComparisonReport
  private previous?: ComparisonReport
  private undo?: Choice
  private running = false

  constructor(db: Database, readers: Readers) {
    this.db = db
    this.readers = readers
    db.pragma('secure_delete = ON')
    db.exec(`CREATE TABLE IF NOT EXISTS reports (slot TEXT PRIMARY KEY, stamp INTEGER, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decisions (a TEXT, b TEXT, same INTEGER NOT NULL, PRIMARY KEY (a,b));`)
    this.snapshot = this.load('current') ?? { collections: { local: localEmpty() }, comparedAt: null, groups: [] }
    this.current = new ComparisonReport(this.snapshot)
  }

  private load(slot: string): Snapshot | undefined {
    const row = this.db.prepare<[string], { body: string }>('SELECT body FROM reports WHERE slot=?').get(slot)
    return row && JSON.parse(row.body)
  }

  status(previous = false): ComparisonStatus {
    const snapshot = previous ? this.load('previous') : this.snapshot
    if (!snapshot) throw stale()
    const report = previous ? (this.previous ??= new ComparisonReport(snapshot)) : this.current
    const stamp = this.db.prepare<[], { stamp: number }>("SELECT stamp FROM reports WHERE slot='previous'").get()
    return {
      revision: report.revision,
      counts: report.counts,
      comparedAt: snapshot.comparedAt,
      sources: providers.flatMap(key => (snapshot.collections[key] ? [describe(snapshot.collections[key]!)] : [])),
      previousAt: previous ? null : (stamp?.stamp ?? null),
      direct: this.readers.direct,
      progress: null,
    }
  }

  report(revision: string) {
    if (this.previous?.revision === revision) return this.previous
    if (this.current.revision !== revision) throw stale()
    return this.current
  }

  private decisions(items: Item[], mutation?: Choice): Decision[] {
    const byKey = new Map(items.map((item, index) => [item.key, index]))
    const pairs: Decision[] = []
    const add = ({ a, b, same }: Choice) => {
      const left = byKey.get(a)
      const right = byKey.get(b)
      if (left != null && right != null && same != null) pairs.push([left, right, !!same])
    }
    for (const row of this.db.prepare<[], Choice>('SELECT a,b,same FROM decisions ORDER BY a,b').iterate()) {
      if (mutation && row.a === mutation.a && row.b === mutation.b) continue
      add(row)
    }
    if (mutation) add(mutation)
    return pairs
  }

  private mutation(action: InternalAction): Choice | undefined {
    if (action.kind === 'undo') {
      if (!this.undo || action.revision !== this.current.revision) throw stale()
      return this.undo
    }
    if (action.kind !== 'decide' && action.kind !== 'reopen') return
    const group = this.current.group(action.revision, action.index)
    const pair = action.kind === 'decide' ? group.review : group.manual[action.decision]
    if (!pair) throw stale()
    return choice(
      this.current.items[pair[0]].key,
      this.current.items[pair[1]].key,
      action.kind === 'decide' ? action.same : null,
    )
  }

  private store(
    next: Snapshot,
    mutation: Choice | undefined,
    purge: ComparisonRemote | undefined,
    changedScope: boolean,
  ) {
    const db = this.db
    const partial = Object.values(next.collections).some(s => s.enabled && s.issue)
    const wasComplete =
      this.snapshot.comparedAt && !Object.values(this.snapshot.collections).some(s => s.enabled && s.issue)
    const body = JSON.stringify(next)
    const inverse = db.transaction(() => {
      if (purge) db.prepare('DELETE FROM decisions WHERE a LIKE ? OR b LIKE ?').run(purge + ':%', purge + ':%')
      let inverse: Choice | undefined
      if (mutation) {
        const { a, b, same } = mutation
        const old = db
          .prepare<[string, string], { same: number }>('SELECT same FROM decisions WHERE a=? AND b=?')
          .get(a, b)
        inverse = { a, b, same: old ? !!old.same : null }
        if (same === null) db.prepare('DELETE FROM decisions WHERE a=? AND b=?').run(a, b)
        else db.prepare('INSERT OR REPLACE INTO decisions VALUES (?,?,?)').run(a, b, Number(same))
      }
      if (changedScope || !partial) db.prepare("DELETE FROM reports WHERE slot='previous'").run()
      else if (wasComplete)
        db.prepare(
          "INSERT OR REPLACE INTO reports SELECT 'previous',stamp,body FROM reports WHERE slot='current'",
        ).run()
      db.prepare("INSERT OR REPLACE INTO reports VALUES ('current',?,?)").run(next.comparedAt, body)
      return inverse
    })()
    this.previous = undefined
    this.undo = inverse
  }

  private async account(
    source: ComparisonRemote,
    namespace: string,
    connecting: boolean,
    signal: AbortSignal,
    progress: Progress,
  ) {
    if (!this.readers.direct[source])
      throw new ComparisonError('La conexión directa no está disponible en esta instalación.')
    progress({ phase: source })
    const raw =
      source === 'spotify'
        ? await this.readers.spotify(namespace, signal, progress)
        : await this.readers.native.apple(connecting, signal)
    signal.throwIfAborted()
    return captured(source, 'account', namespace, remoteItems(source, namespace, raw))
  }

  async run(action: InternalAction, signal: AbortSignal, progress: Progress): Promise<ComparisonStatus> {
    if (this.running) throw new ComparisonError('Ya hay una comparación en curso.')
    this.running = true
    try {
      signal.throwIfAborted()
      const collections: Collections = { ...this.snapshot.collections }
      const mutation = this.mutation(action)
      let purge: ComparisonRemote | undefined
      const changedScope = action.kind !== 'refresh' && !mutation
      if (action.kind === 'connect' || action.kind === 'import') {
        const provider = action.provider
        const namespace = action.connection ?? randomUUID()
        if (action.kind === 'import') {
          if (!action.file) throw incomplete()
          progress({ phase: provider })
          const raw = await this.readers.native.imported(provider, action.file, signal)
          collections[provider] = captured(provider, 'file', namespace, remoteItems(provider, namespace, raw))
        } else collections[provider] = await this.account(provider, namespace, true, signal, progress)
        purge = provider
      } else if (action.kind === 'disconnect') {
        delete collections[action.provider]
        purge = action.provider
      } else if (action.kind === 'enable') {
        const source = collections[action.provider]
        if (!source) throw stale()
        collections[action.provider] = { ...source, enabled: action.enabled }
      }

      const active = remotes.some(key => collections[key]?.enabled)
      const read = active && ['refresh', 'import', 'connect', 'enable'].includes(action.kind)
      if (action.kind === 'refresh' || (action.kind === 'enable' && action.enabled)) {
        for (const key of remotes) {
          if (action.kind === 'enable' && key !== action.provider) continue
          const source = collections[key]
          if (!source?.enabled || source.mode !== 'account') continue
          if (source.retryAt && source.retryAt > Date.now()) continue
          try {
            collections[key] = await this.account(key, source.namespace, false, signal, progress)
          } catch (error) {
            signal.throwIfAborted()
            collections[key] = failed(source, error)
          }
        }
      }
      let verifyLocal: (() => Promise<void>) | undefined
      if (read) {
        progress({ phase: 'local' })
        try {
          const { items, verify } = await this.readers.local(signal, progress)
          collections.local = captured('local', 'local', 'library', items)
          verifyLocal = verify
        } catch (error) {
          signal.throwIfAborted()
          collections.local = failed(collections.local ?? localEmpty(), error)
        }
      }
      if (!remotes.some(key => collections[key])) collections.local = localEmpty()
      signal.throwIfAborted()
      const items = active ? completeItems(collections) : []
      progress({ phase: 'matching' })
      let groups: Snapshot['groups']
      try {
        groups = await this.readers.native.match(items, this.decisions(items, mutation), signal)
      } catch (error) {
        signal.throwIfAborted()
        if (action.kind !== 'disconnect') throw error
        // Purging a disconnected account must still work if the native
        // comparator is missing. Do not retain a result that used its data.
        groups = []
        for (const source of remotes) {
          const remaining = collections[source]
          if (remaining?.enabled) collections[source] = failed(remaining, error)
        }
      }
      await verifyLocal?.()
      signal.throwIfAborted()
      const next: Snapshot = {
        collections,
        groups,
        comparedAt: active ? (read ? Date.now() : this.snapshot.comparedAt) : null,
      }
      const report = new ComparisonReport(next)
      progress({ phase: 'saving' })
      this.store(next, mutation, purge, changedScope)
      if (action.kind === 'undo') this.undo = undefined
      this.current = report
      this.snapshot = next
      return this.status()
    } finally {
      this.running = false
    }
  }
}
