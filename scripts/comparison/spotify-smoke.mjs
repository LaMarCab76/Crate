// Exercise the real loopback listener without opening a browser or contacting
// Spotify. Only use synthetic sessions and an in-memory credential store.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { SpotifySession } from '../../electron/main/comparison/spotify.ts'

let saved, callback, challenge
let grants = 0
let reads = 0
const store = {
  read: () => saved,
  save: value => {
    saved = value
  },
}
const approve = async url => {
  const auth = new URL(url)
  assert.equal(auth.origin, 'https://accounts.spotify.com')
  assert.equal(auth.searchParams.get('scope'), 'user-library-read')
  challenge = auth.searchParams.get('code_challenge')
  callback = new URL(auth.searchParams.get('redirect_uri'))
  assert.equal(callback.origin, 'http://127.0.0.1:47129')
  callback.searchParams.set('code', 'test-authorization')
  callback.searchParams.set('state', 'invalid')
  assert.equal((await fetch(callback)).status, 400)
  callback.searchParams.set('state', auth.searchParams.get('state'))
  assert.equal((await fetch(callback)).status, 200)
}
const request = async (url, init) => {
  if (url === 'https://accounts.spotify.com/api/token') {
    grants++
    assert.equal(init.method, 'POST')
    assert.equal(init.body.has('client_secret'), false)
    if (grants === 1) {
      assert.equal(init.body.get('code'), 'test-authorization')
      assert.equal(createHash('sha256').update(init.body.get('code_verifier')).digest('base64url'), challenge)
    } else assert.equal(init.body.get('refresh_token'), 'test-refresh')
    return Response.json({
      access_token: 'test-only',
      refresh_token: 'test-refresh',
      expires_in: 3600,
      scope: 'user-library-read',
    })
  }
  assert.equal(url, 'https://api.spotify.com/v1/me/tracks?limit=50&offset=0')
  assert.equal(init.headers.Authorization, 'Bearer test-only')
  return ++reads === 1
    ? new Response(null, { status: 401 })
    : Response.json({ total: 0, offset: 0, items: [], next: null })
}
const signal = AbortSignal.timeout(10_000)
const session = new SpotifySession('client', store, approve, request)
const id = await session.connect(signal)
await session.read(id, signal, () => {})
assert.equal(grants, 2)
assert.equal(saved, undefined)
session.commit()
assert.deepEqual(saved, { connection: id, refresh: 'test-refresh' })
const restored = new SpotifySession('client', store, approve, request)
await restored.read(id, signal, () => {})
assert.equal(grants, 3)
restored.disconnect()
assert.equal(saved, undefined)
console.log(
  'PASS: PKCE loopback, state validation, read-only scope, 401 renewal, restoration and disconnect. No external requests.',
)
