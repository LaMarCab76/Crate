import { createHash } from 'node:crypto'
import { normalizeIsrcs } from '../library/isrc.ts'
import type {
  ComparisonAction,
  ComparisonFilter,
  ComparisonPage,
  ComparisonProgress,
  ComparisonProvider,
  ComparisonQuery,
  ComparisonReason,
  ComparisonRemote,
  ComparisonSource,
  ComparisonStatus,
  ComparisonTrack,
} from '../../../shared/types/comparison.ts'

// Only the main process can add a path (from the native picker) or a connection id.
export type InternalAction = ComparisonAction & { file?: string; connection?: string }
export type Command =
  | { kind: 'status'; previous?: boolean }
  | { kind: 'run'; action: InternalAction }
  | { kind: 'page'; query: ComparisonQuery }
  | { kind: 'detail'; revision: string; index: number }

export interface Item extends ComparisonTrack {
  // Scope and evidence are part of the key. Replacing a file, edition, or
  // account invalidates just the affected decisions. No paths leave the reader.
  key: string
  artwork?: string
}
export interface Collection extends ComparisonSource {
  namespace: string
  items: Item[]
}
export type Collections = Partial<Record<ComparisonProvider, Collection>>
export type Decision = [number, number, boolean]
export interface Group {
  members: number[]
  method: ComparisonReason | null
  review: [number, number, ComparisonReason] | null
  manual: Decision[]
}
export interface Snapshot {
  collections: Collections
  comparedAt: number | null
  groups: Group[]
}
export interface RawSong {
  id: string
  title: string
  album?: string
  artist?: string
  durationMs?: number | null
  explicit?: boolean | null
  isrcs?: string[]
  format?: string
  artwork?: string
  appleUrl?: string
}
export type Progress = (event: ComparisonProgress) => void

export class ComparisonError extends Error {
  retryAt?: number
  constructor(message: string, retryAt?: number) {
    super(message)
    this.retryAt = retryAt
  }
}

export const incomplete = () => new ComparisonError('La lectura quedó incompleta. Volvé a intentarlo.')
export const stale = () => new ComparisonError('La comparación cambió. Volvé a abrir el detalle.')
export function messageOf(error: unknown): string {
  return error instanceof ComparisonError
    ? error.message
    : 'No se pudo completar la comparación. Volvé a intentarlo.'
}

export function makeItem(source: ComparisonProvider, namespace: string, song: RawSong): Item {
  const { id, title, artist = '', album = '', explicit, durationMs, isrcs, format, artwork } = song
  if (
    typeof id !== 'string' ||
    !id ||
    typeof title !== 'string' ||
    !title.trim() ||
    typeof artist !== 'string' ||
    typeof album !== 'string' ||
    title.length > 2048 ||
    artist.length > 2048 ||
    album.length > 2048 ||
    (explicit != null && typeof explicit !== 'boolean')
  )
    throw incomplete()
  const track: ComparisonTrack = {
    source,
    title: title.trim(),
    artist: artist.trim(),
    album: album.trim(),
    durationMs:
      typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
        ? Math.round(durationMs)
        : null,
    isrcs: normalizeIsrcs(isrcs),
    explicit: explicit ?? undefined,
    format,
  }
  const digest = createHash('sha256')
    .update(JSON.stringify([namespace, id, track]))
    .digest('hex')
  const spotifyId = id.replace(/^spotify:track:/, '')
  if (source === 'spotify' && /^[0-9a-zA-Z]{22}$/.test(spotifyId)) {
    track.link = 'https://open.spotify.com/track/' + spotifyId
  } else if (source === 'apple' && song.appleUrl?.startsWith('https://music.apple.com/')) {
    const url = new URL(song.appleUrl)
    if (url.origin === 'https://music.apple.com') track.link = url.href
  }
  return { ...track, key: source + ':' + digest, artwork }
}

export const remotes: ComparisonRemote[] = ['spotify', 'apple']
export const providers: ComparisonProvider[] = ['local', ...remotes]

export function completeItems(collections: Collections): Item[] {
  const items: Item[] = []
  for (const provider of providers) {
    const source = collections[provider]
    if (source?.enabled && !source.issue) {
      for (const item of source.items) items.push(item)
    }
  }
  return items
}

export function describe(collection: Collection): ComparisonSource {
  const { provider, mode, enabled, updatedAt, count, issue, retryAt } = collection
  return { provider, mode, enabled, updatedAt, count, issue, retryAt }
}

export type Counts = Record<ComparisonFilter, number | null>
export type Result =
  | ComparisonStatus
  | ComparisonPage
  | import('../../../shared/types/comparison.ts').ComparisonDetail
