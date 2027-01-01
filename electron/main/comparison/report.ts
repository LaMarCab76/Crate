import { randomUUID } from 'node:crypto'
import type {
  ComparisonCells,
  ComparisonDetail,
  ComparisonFilter,
  ComparisonPage,
  ComparisonQuery,
  ComparisonRow,
  ComparisonTrack,
} from '../../../shared/types/comparison.ts'
import { completeItems, providers, stale, type Counts, type Group, type Item, type Snapshot } from './domain.ts'

const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' })
function fold(text: string) {
  return text.toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu, '')
}

export function includes(row: ComparisonRow, filter: ComparisonFilter): boolean {
  const { cells } = row
  const pending = Object.values(cells).includes('review')
  switch (filter) {
    case 'all':
      return true
    case 'review':
      return pending
    case 'manual':
      return row.manual
    case 'common':
      return Object.values(cells).every(value => value === 'yes')
    case 'missing':
      return !pending && cells.local === 'no' && (cells.spotify === 'yes' || cells.apple === 'yes')
    case 'localOnly':
      return cells.local === 'yes' && (cells.spotify ?? 'no') === 'no' && (cells.apple ?? 'no') === 'no'
    case 'noSpotify':
      return !pending && cells.spotify === 'no'
    case 'noApple':
      return !pending && cells.apple === 'no'
  }
}

function visible({ key, artwork, ...track }: Item): ComparisonTrack {
  return track
}

export class ComparisonReport {
  readonly revision = randomUUID()
  readonly items: Item[]
  readonly groups: Group[]
  readonly counts: Counts
  private rows: ComparisonRow[]
  private searches: string[]
  private order?: { id: string; rows: ComparisonRow[] }

  constructor(snapshot: Snapshot) {
    const { collections, groups } = snapshot
    this.items = completeItems(collections)
    this.groups = groups
    const defaults: ComparisonCells = {}
    for (const p of providers) if (collections[p]?.enabled) defaults[p] = collections[p]?.issue ? 'unread' : 'no'
    const partial = Object.values(defaults).includes('unread')
    const counts: Counts = {
      all: 0,
      review: 0,
      manual: 0,
      missing: defaults.local === 'no' && (defaults.spotify === 'no' || defaults.apple === 'no') ? 0 : null,
      localOnly: partial ? null : 0,
      common: partial ? null : 0,
      noApple: defaults.apple === 'no' ? 0 : null,
      noSpotify: defaults.spotify === 'no' ? 0 : null,
    }
    this.searches = []
    this.rows = groups.map((group, index) => {
      const tracks = group.members.map(offset => this.items[offset])
      const cells = { ...defaults }
      for (const track of tracks) cells[track.source] = 'yes'
      if (group.review) {
        const [left, right] = group.review
        cells[this.items[group.members.includes(left) ? right : left].source] = 'review'
      }
      const { title, artist, album } = tracks[0]
      this.searches.push(fold(tracks.map(t => [t.title, t.artist, t.album].join(' ')).join(' ')))
      const row = {
        index,
        title,
        artist,
        album,
        cells,
        manual: group.manual.length > 0,
        artwork: tracks.find(track => track.artwork)?.artwork ?? null,
      }
      for (const key of Object.keys(counts) as ComparisonFilter[]) {
        if (counts[key] != null && includes(row, key)) counts[key]!++
      }
      return row
    })
    this.counts = counts
  }

  page(query: ComparisonQuery): ComparisonPage {
    if (query.revision !== this.revision) throw stale()
    const { search, sort, filter, descending, offset, limit } = query
    const text = fold(search.trim())
    const id = JSON.stringify([text, sort, filter, descending])
    if (this.order?.id !== id) {
      const rows = this.rows.filter(row => includes(row, filter) && this.searches[row.index].includes(text))
      if (sort !== 'default') rows.sort((a, b) => collator.compare(a[sort], b[sort]) * (descending ? -1 : 1))
      this.order = { id, rows }
    }
    const { rows } = this.order
    return { revision: this.revision, offset, total: rows.length, rows: rows.slice(offset, offset + limit) }
  }

  group(revision: string, index: number): Group {
    if (revision !== this.revision || !this.groups[index]) throw stale()
    return this.groups[index]
  }

  detail(revision: string, index: number): ComparisonDetail {
    const group = this.group(revision, index)
    const positions = [...group.members]
    let review: [number, number] | null = null
    if (group.review) {
      const [a, b] = group.review
      if (!positions.includes(a)) positions.push(a)
      if (!positions.includes(b)) positions.push(b)
      review = [positions.indexOf(a), positions.indexOf(b)]
    }
    const label = (i: number) => this.items[i].title + ' · ' + this.items[i].artist
    return {
      ...this.rows[index],
      tracks: positions.map(i => visible(this.items[i])),
      review,
      reason: group.review?.[2] ?? group.method,
      decisions: group.manual.map(([a, b, same]) => ({ left: label(a), right: label(b), same })),
    }
  }
}
