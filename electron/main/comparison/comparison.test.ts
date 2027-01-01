import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { actionOf, queryOf } from './validation.ts'
import { authorizationUrl, readSavedTracks, retryAt, SpotifySession } from './spotify.ts'
import { ComparisonError, makeItem } from './domain.ts'
import { normalizeIsrcs } from '../library/isrc.ts'
import { serializeTrackExtendedMetadata } from '../library/MetadataExtractor.ts'

const signal = new AbortController().signal
const quiet = () => {}
const song = (index: number) => ({
  track: {
    id: String(index),
    name: 'Pista ' + index,
    artists: [{ name: 'Río' }],
    album: { name: 'A' },
    duration_ms: 204030,
    external_ids: { isrc: 'AR-AAA-27-00001' },
    explicit: false,
  },
})
const page = (from: number, count: number, total: number) =>
  Response.json({
    items: Array.from({ length: count }, (_, index) => song(index + from)),
    offset: from,
    total,
    next: from + count < total ? 'https://example.invalid/never-follow' : null,
  })

test('ISRC tags are normalized, deduplicated, optional and preserved alongside MusicBrainz tags', () => {
  const isrcs = normalizeIsrcs(['ar-aaa-27-00001', 'ARAAA2700001', null, 'bad', 'USXYZ2200011'])
  assert.deepEqual(isrcs, ['ARAAA2700001', 'USXYZ2200011'])
  const serialized = serializeTrackExtendedMetadata({
    isrcs,
    releaseTypes: [],
    musicbrainzRecordingId: 'r',
    musicbrainzTrackId: null,
    musicbrainzAlbumId: null,
    musicbrainzReleaseGroupId: null,
    musicbrainzArtistIds: [],
    musicbrainzAlbumArtistIds: [],
  })
  assert.equal(JSON.parse(serialized).musicbrainzRecordingId, 'r')
  assert.deepEqual(JSON.parse(serialized).isrcs, isrcs)
  const item = { id: '1', title: 'Title', artist: 'A' }
  const key = makeItem('spotify', 'first', item).key
  assert.notEqual(key, makeItem('spotify', 'second', item).key)
  assert.notEqual(key, makeItem('spotify', 'first', { ...item, title: 'Edit' }).key)
})

test('IPC constructs whitelisted commands and rejects unbounded pages and untrusted identifiers', () => {
  assert.deepEqual(actionOf({ kind: 'import', provider: 'spotify', file: '/private/data', connection: 'x' }), {
    kind: 'import',
    provider: 'spotify',
  })
  assert.throws(() => actionOf({ kind: 'connect', provider: 'local' }))
  assert.throws(() => actionOf({ kind: 'decide', revision: '1', index: -1, same: 'yes' }))
  const q = {
    revision: '0'.repeat(36),
    offset: 0,
    limit: 100,
    filter: 'all',
    search: '',
    sort: 'title',
    descending: false,
  }
  assert.deepEqual(queryOf(q), q)
  for (const invalid of [
    { limit: 251 },
    { filter: '__proto__' },
    { search: 'a'.repeat(257) },
    { offset: -1 },
    { sort: 'key' },
  ]) {
    assert.throws(() => queryOf({ ...q, ...invalid }))
  }
})

test('Spotify PKCE asks only for read access and uses a loopback IP and fresh state', () => {
  const auth = new URL(authorizationUrl('client', 'verifier', 'state'))
  assert.equal(auth.origin, 'https://accounts.spotify.com')
  assert.equal(auth.searchParams.get('scope'), 'user-library-read')
  assert.equal(auth.searchParams.get('redirect_uri'), 'http://127.0.0.1:47129/callback')
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(auth.searchParams.get('state'), 'state')
  assert.equal(auth.searchParams.has('client_secret'), false)
})

test('multi-page read only uses /me/tracks and rechecks the first page', async () => {
  const seen: number[] = []
  const tracks = await readSavedTracks(
    async url => {
      const endpoint = new URL(url)
      assert.equal(endpoint.origin + endpoint.pathname, 'https://api.spotify.com/v1/me/tracks')
      const offset = Number(endpoint.searchParams.get('offset'))
      seen.push(offset)
      return page(offset, offset === 0 ? 50 : 2, 52)
    },
    signal,
    quiet,
  )
  assert.deepEqual(seen, [0, 50, 0])
  assert.equal(tracks.length, 52)
  assert.equal(tracks[51].durationMs, 204030)
  assert.equal(tracks[0].explicit, false)
})

test('incomplete, unstable and inaccessible pages can never become absences', async () => {
  for (const result of [
    new Response('', { status: 403 }),
    new Response('', { status: 401 }),
    page(1, 1, 1),
    page(0, 0, 1),
    Response.json({ items: [song(1), song(1)], total: 2, offset: 0 }),
    Response.json({ items: [{ track: null }], offset: 0, total: 1 }),
  ]) {
    await assert.rejects(
      readSavedTracks(async () => result, signal, quiet),
      ComparisonError,
    )
  }
  let i = 0
  const changed = [page(0, 50, 51), page(50, 1, 51), page(0, 50, 52)]
  await assert.rejects(
    readSavedTracks(async () => changed[i++], signal, quiet),
    ComparisonError,
  )
  const limited = new Response('', { status: 429, headers: { 'Retry-After': '120' } })
  const now = Date.now()
  assert.ok(retryAt(limited) >= now + 120000)
  await assert.rejects(
    readSavedTracks(async () => limited, signal, quiet),
    (error: ComparisonError) => !!error.retryAt,
  )
})

test('token refresh, rotation and cooldown use only a matching account', async () => {
  let requests = 0,
    saves = 0
  const session = new SpotifySession(
    'client',
    {
      read: () => ({ connection: 'account', refresh: 'test' }),
      save: value => {
        assert.deepEqual(value, { connection: 'account', refresh: 'rotated' })
        saves++
      },
    },
    async () => {
      throw new Error('no browser')
    },
    async (url, init) => {
      requests++
      if (String(url).endsWith('/api/token')) {
        assert.equal(init?.method, 'POST')
        return Response.json({
          access_token: 'temporary',
          refresh_token: 'rotated',
          expires_in: 3600,
          scope: 'user-library-read',
        })
      }
      assert.equal(init?.redirect, 'error')
      return new Response('', { status: 429, headers: { 'Retry-After': '120' } })
    },
  )
  await assert.rejects(session.read('other', signal, quiet))
  assert.equal(requests, 0)
  await assert.rejects(session.read('account', signal, quiet))
  await assert.rejects(session.read('account', signal, quiet))
  assert.equal(requests, 2)
  assert.equal(saves, 1)
})

test('source links come only from a Spotify track id or a MusicKit Apple URL', () => {
  const entry = { id: 'spotify:track:01234567890123456789AB', title: 'Faro' }
  assert.equal(makeItem('spotify', 'test', entry).link, 'https://open.spotify.com/track/01234567890123456789AB')
  assert.equal(makeItem('spotify', 'test', { ...entry, id: 'https://example.invalid/' }).link, undefined)
  assert.equal(
    makeItem('apple', 'test', { ...entry, appleUrl: 'https://music.apple.com.example.invalid/' }).link,
    undefined,
  )
  assert.equal(
    makeItem('apple', 'test', { ...entry, appleUrl: 'https://music.apple.com/ar/song/123' }).link,
    'https://music.apple.com/ar/song/123',
  )
  assert.throws(() => actionOf({ kind: 'connect', provider: 'spotify', clientId: 'not valid' }))
  assert.equal(actionOf({ kind: 'connect', provider: 'spotify', clientId: 'A'.repeat(32) }).kind, 'connect')
})
