export const comparisonProviders = ['local', 'spotify', 'apple'] as const
export type ComparisonProvider = (typeof comparisonProviders)[number]
export type ComparisonRemote = Exclude<ComparisonProvider, 'local'>
export const comparisonFilters = [
  'all',
  'missing',
  'localOnly',
  'review',
  'common',
  'noSpotify',
  'noApple',
  'manual',
] as const
export type ComparisonFilter = (typeof comparisonFilters)[number]
export type ComparisonCells = Partial<Record<ComparisonProvider, 'yes' | 'no' | 'review' | 'unread'>>
export type ComparisonReason =
  | 'isrc'
  | 'metadata'
  | 'version'
  | 'differentIsrc'
  | 'explicit'
  | 'duration'
  | 'missingDuration'
  | 'credits'
  | 'alternateTitle'
  | 'ambiguous'
  | 'conflict'

export interface ComparisonSource {
  provider: ComparisonProvider
  mode: 'local' | 'account' | 'file'
  enabled: boolean
  updatedAt: number | null
  count: number
  issue?: string
  retryAt?: number
}

export interface ComparisonProgress {
  phase: 'connecting' | 'local' | 'apple' | 'spotify' | 'matching' | 'saving'
  done?: number
  total?: number
}

export interface ComparisonStatus {
  revision: string
  sources: ComparisonSource[]
  direct: Record<ComparisonRemote, boolean>
  comparedAt: number | null
  previousAt: number | null
  counts: Record<ComparisonFilter, number | null>
  progress: ComparisonProgress | null
  spotifyClientId?: string
  temporarySession?: boolean
  storageWarning?: string
}

export interface ComparisonRow {
  index: number
  title: string
  artist: string
  album: string
  artwork: string | null
  cells: ComparisonCells
  manual: boolean
}

export interface ComparisonTrack {
  source: ComparisonProvider
  title: string
  artist: string
  album: string
  durationMs: number | null
  isrcs: string[]
  explicit?: boolean
  format?: string
  link?: string
}

export interface ComparisonDetail extends ComparisonRow {
  tracks: ComparisonTrack[]
  reason: ComparisonReason | null
  // The pair under review is referenced by offset within tracks, not a provider id.
  review: [number, number] | null
  decisions: { same: boolean; left: string; right: string }[]
}

export interface ComparisonQuery {
  revision: string
  filter: ComparisonFilter
  search: string
  sort: 'title' | 'album' | 'default'
  descending: boolean
  offset: number
  limit: number
}

export interface ComparisonPage {
  revision: string
  offset: number
  total: number
  rows: ComparisonRow[]
}

export type ComparisonAction =
  | { kind: 'connect'; provider: ComparisonRemote; clientId?: string }
  | { kind: 'import' | 'disconnect'; provider: ComparisonRemote }
  | { kind: 'enable'; provider: ComparisonRemote; enabled: boolean }
  | { kind: 'refresh' }
  | { kind: 'decide'; revision: string; index: number; same: boolean }
  | { kind: 'reopen'; revision: string; index: number; decision: number }
  | { kind: 'undo'; revision: string }

export interface ComparisonApi {
  status(previous?: boolean): Promise<ComparisonStatus>
  run(action: ComparisonAction): Promise<ComparisonStatus>
  cancel(): Promise<void>
  page(query: ComparisonQuery): Promise<ComparisonPage>
  detail(revision: string, index: number): Promise<ComparisonDetail>
  onProgress(handler: (event: ComparisonProgress | null) => void): () => void
}
