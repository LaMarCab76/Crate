import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { ComparisonError, incomplete, type Progress, type RawSong } from './domain.ts'

const SCOPE = 'user-library-read'
const REDIRECT = 'http://127.0.0.1:47129/callback'
const ACCOUNTS = 'https://accounts.spotify.com'
const EXPIRED = 'Venció el acceso a Spotify. Volvé a conectar la cuenta.'
const timeout = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(30_000)])

interface Session {
  connection: string
  refresh: string
  token?: string
  expires?: number
}

export interface SessionStore {
  read(): Session | undefined
  save(session: Pick<Session, 'connection' | 'refresh'> | undefined): void
}

type Fetcher = typeof fetch
type OpenBrowser = (url: string) => Promise<void>
type Json = Record<string, unknown>
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

export function authorizationUrl(clientId: string, verifier: string, state: string): string {
  const url = new URL('/authorize', ACCOUNTS)
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: REDIRECT,
    state,
    scope: SCOPE,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString()
  return url.href
}

function authorize(url: string, state: string, open: OpenBrowser, signal: AbortSignal): Promise<string> {
  const redirect = new URL(REDIRECT)
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    let finished = false
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Security-Policy', "default-src 'none'")
      res.setHeader('Referrer-Policy', 'no-referrer')
      let incoming: URL | undefined
      try {
        incoming = new URL(req.url ?? '', REDIRECT)
      } catch {
        /* reject below */
      }
      if (
        finished ||
        !incoming ||
        req.method !== 'GET' ||
        req.headers.host !== redirect.host ||
        incoming.origin !== redirect.origin ||
        incoming.pathname !== redirect.pathname ||
        incoming.searchParams.get('state') !== state
      ) {
        res.writeHead(400).end('Respuesta no válida.')
        return
      }
      const code = incoming.searchParams.get('code')
      res.end('Volvé a Crate para continuar. Ya podés cerrar esta pestaña.')
      finish(code || undefined)
    })
    function finish(code?: string) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      server.close()
      server.closeAllConnections()
      if (code) resolve(code)
      else reject(new ComparisonError('No se completó la autorización de Spotify. Volvé a intentarlo.'))
    }
    const cancel = () => finish()
    const timer = setTimeout(cancel, 180_000)
    signal.addEventListener('abort', cancel, { once: true })
    server.once('error', cancel)
    server.listen(Number(redirect.port), redirect.hostname, () => {
      if (!finished) void open(url).catch(cancel)
    })
  })
}

export function retryAt(response: Response): number {
  const raw = response.headers.get('Retry-After')
  const seconds = Number(raw)
  const when = raw && Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(raw ?? '')
  return Number.isFinite(when) && when > Date.now() ? when : Date.now() + 60_000
}

function songFromItem(item: unknown): RawSong | null {
  if (!object(item) || !object(item.track)) throw incomplete()
  const t = item.track
  if (t.is_local === true || t.type === 'episode') return null
  if (
    typeof t.id !== 'string' ||
    !t.id ||
    typeof t.name !== 'string' ||
    !t.name.trim() ||
    !Array.isArray(t.artists)
  )
    throw incomplete()
  return {
    id: t.id,
    title: t.name,
    artist: t.artists
      .map(v => (object(v) && typeof v.name === 'string' ? v.name : ''))
      .filter(Boolean)
      .join(', '),
    album: object(t.album) && typeof t.album.name === 'string' ? t.album.name : '',
    durationMs: typeof t.duration_ms === 'number' ? t.duration_ms : null,
    explicit: typeof t.explicit === 'boolean' ? t.explicit : undefined,
    isrcs: object(t.external_ids) && typeof t.external_ids.isrc === 'string' ? [t.external_ids.isrc] : [],
  }
}

// Never follow an address returned by an API with a bearer token. Request only
// the user's saved tracks, checking the page boundaries and the initial anchor.
export async function readSavedTracks(
  request: (url: string) => Promise<Response>,
  signal: AbortSignal,
  progress: Progress,
): Promise<RawSong[]> {
  const tracks: RawSong[] = []
  const ids = new Set<string>()
  let total: number | undefined
  let offset = 0
  let first = ''
  for (;;) {
    signal.throwIfAborted()
    const response = await request('https://api.spotify.com/v1/me/tracks?limit=50&offset=' + offset)
    if (response.status === 401) throw new ComparisonError(EXPIRED)
    if (response.status === 403)
      throw new ComparisonError('Spotify no autorizó la lectura de tus Me gusta. Revisá el acceso de Crate.')
    if (response.status === 429) {
      const until = retryAt(response)
      throw new ComparisonError(
        'Spotify limitó las consultas. Reintentá después de ' + new Date(until).toLocaleString('es-AR') + '.',
        until,
      )
    }
    if (!response.ok) throw incomplete()
    const page: unknown = await response.json()
    if (
      !object(page) ||
      !Array.isArray(page.items) ||
      page.items.length > 50 ||
      page.offset !== offset ||
      typeof page.total !== 'number' ||
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      page.total > 250_000 ||
      (total != null && page.total !== total)
    )
      throw incomplete()
    const songs = page.items.map(songFromItem)
    const signature = JSON.stringify(songs.map(song => song?.id))
    if (offset === 0 && total != null) {
      if (signature !== first) throw incomplete()
      break
    }
    if (offset === 0) first = signature
    total = page.total
    for (const song of songs) {
      if (!song) continue
      if (ids.has(song.id)) throw incomplete()
      ids.add(song.id)
      tracks.push(song)
    }
    offset += page.items.length
    progress({ phase: 'spotify', done: offset, total })
    if (offset === total) {
      if (page.next) throw incomplete()
      if (total <= 50) break
      offset = 0
    } else if (offset > total || !page.items.length || !page.next) throw incomplete()
  }
  return tracks
}

export class SpotifySession {
  private clientId: string
  private store: SessionStore
  private open: OpenBrowser
  private fetcher: Fetcher
  private current?: Session
  private pending?: Session
  private limitedUntil = 0

  constructor(clientId: string, store: SessionStore, open: OpenBrowser, fetcher: Fetcher = fetch) {
    this.clientId = clientId
    this.store = store
    this.open = open
    this.fetcher = fetcher
  }

  private async exchange(fields: Record<string, string>, signal: AbortSignal): Promise<Session> {
    const response = await this.fetcher(ACCOUNTS + '/api/token', {
      method: 'POST',
      redirect: 'error',
      signal: timeout(signal),
      body: new URLSearchParams({ client_id: this.clientId, ...fields }),
    })
    if (!response.ok) throw new ComparisonError(EXPIRED)
    const data: unknown = await response.json()
    const refresh =
      object(data) && typeof data.refresh_token === 'string' ? data.refresh_token : fields.refresh_token
    if (
      !refresh ||
      !object(data) ||
      typeof data.access_token !== 'string' ||
      !data.access_token ||
      (data.scope != null && data.scope !== SCOPE) ||
      typeof data.expires_in !== 'number'
    )
      throw incomplete()
    return {
      connection: randomUUID(),
      refresh,
      token: data.access_token,
      expires: Date.now() + data.expires_in * 1000,
    }
  }

  async connect(signal: AbortSignal): Promise<string> {
    if (!this.clientId) throw new ComparisonError('La conexión directa con Spotify no está configurada.')
    const verifier = randomBytes(64).toString('base64url')
    const state = randomBytes(32).toString('base64url')
    const code = await authorize(authorizationUrl(this.clientId, verifier, state), state, this.open, signal)
    this.pending = await this.exchange(
      { grant_type: 'authorization_code', redirect_uri: REDIRECT, code_verifier: verifier, code },
      signal,
    )
    return this.pending.connection
  }

  commit() {
    this.current = this.pending
    this.pending = undefined
    this.persist()
  }

  discard() {
    this.pending = undefined
  }

  disconnect() {
    this.current = this.pending = undefined
    this.store.save(undefined)
  }

  private persist() {
    if (this.current) this.store.save({ connection: this.current.connection, refresh: this.current.refresh })
  }

  async read(connection: string, signal: AbortSignal, progress: Progress) {
    if (!this.clientId) throw new ComparisonError(EXPIRED)
    if (this.limitedUntil > Date.now())
      throw new ComparisonError('Spotify limitó las consultas. Esperá antes de reintentar.', this.limitedUntil)
    const session = this.pending ?? (this.current ??= this.store.read())
    if (!session || session.connection !== connection) throw new ComparisonError(EXPIRED)
    const renew = async () => {
      const next = await this.exchange({ grant_type: 'refresh_token', refresh_token: session.refresh }, signal)
      signal.throwIfAborted()
      Object.assign(session, next, { connection })
      if (session === this.current) this.persist()
    }
    try {
      return await readSavedTracks(
        async url => {
          const get = () =>
            this.fetcher(url, {
              headers: { Authorization: 'Bearer ' + session.token },
              redirect: 'error',
              signal: timeout(signal),
            })
          if (!session.token || (session.expires ?? 0) <= Date.now() + 60_000) await renew()
          const response = await get()
          if (response.status !== 401) return response
          await renew()
          return get()
        },
        signal,
        progress,
      )
    } catch (error) {
      if (error instanceof ComparisonError && error.retryAt) this.limitedUntil = error.retryAt
      throw error
    }
  }
}
