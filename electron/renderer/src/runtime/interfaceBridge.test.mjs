import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

function transpileDataUrl(relativePath, substitutions = {}) {
  let source = ts.transpileModule(readFileSync(new URL(relativePath, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  for (const [specifier, target] of Object.entries(substitutions)) {
    source = source.replaceAll(`'${specifier}'`, `'${target}'`).replaceAll(`"${specifier}"`, `"${target}"`)
  }
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
}

const emptyReactUrl = `data:text/javascript;base64,${Buffer.from(
  'export const useEffect = () => {}; export const useRef = v => ({ current: v });',
).toString('base64')}`
const emptyStoreUrl = `data:text/javascript;base64,${Buffer.from(
  'export const useLibraryStore = { getState: () => ({}), subscribe: () => () => {} }; export const usePlaybackStore = { getState: () => ({}), subscribe: () => () => {} }; export const useQueueStore = { getState: () => ({}), subscribe: () => () => {} };',
).toString('base64')}`
const modelsUrl = transpileDataUrl('./interfaceModels.ts')
const readinessUrl = transpileDataUrl('./interfaceReadiness.ts')
const bridgeUrl = transpileDataUrl('./interfaceBridge.ts', {
  react: emptyReactUrl,
  '../stores/libraryStore': emptyStoreUrl,
  '../stores/playbackStore': emptyStoreUrl,
  '../stores/queueStore': emptyStoreUrl,
  './interfaceModels': modelsUrl,
  './interfaceReadiness': readinessUrl,
})

const { createInterfaceGuestStateBuilder } = await import(bridgeUrl)

test('createInterfaceGuestStateBuilder memoizes mapped queue and currentTrack across positionSec ticks', () => {
  const build = createInterfaceGuestStateBuilder()
  const trackA = { id: 't1', dbId: 1, t: 'One', d: 180, artist: 'A', albumTitle: 'Alb', albumId: 'a1', fmt: 'FLAC', q: '24/96', loved: false }
  const trackB = { id: 't2', dbId: 2, t: 'Two', d: 200, artist: 'B', albumTitle: 'Alb', albumId: 'a1', fmt: 'FLAC', q: '24/96', loved: true }
  const queueTracks = [trackA, trackB]
  const queue = { tracks: queueTracks, currentIndex: 0, shuffle: false, repeat: 'off' }

  const s1 = build({ status: 'playing', currentTrack: trackA, positionSec: 1.0, durationSec: 180, volume: 0.8 }, queue, 'library')
  const s2 = build({ status: 'playing', currentTrack: trackA, positionSec: 1.25, durationSec: 180, volume: 0.8 }, queue, 'library')

  assert.equal(s2.playback.positionSec, 1.25)
  assert.equal(s1.queue, s2.queue, 'fast positionSec ticks should reuse the exact memoized queue snapshot')
  assert.equal(s1.queue.tracks, s2.queue.tracks, 'mapped queue tracks slice must not be rebuilt on position ticks')
  assert.equal(s1.playback.currentTrack, s2.playback.currentTrack, 'mapped currentTrack should be reused while unchanged')

  const s3 = build({ status: 'playing', currentTrack: trackA, positionSec: 2.0, durationSec: 180, volume: 0.8 }, { ...queue, shuffle: true }, 'library')
  assert.notEqual(s3.queue, s2.queue, 'shuffle change updates the queue wrapper')
  assert.equal(s3.queue.tracks, s2.queue.tracks, 'mapped tracks array stays cached when queue.tracks identity is unchanged')
  assert.equal(s3.queue.shuffle, true)

  const s4 = build({ status: 'playing', currentTrack: trackB, positionSec: 0, durationSec: 200, volume: 0.8 }, { ...queue, tracks: [trackB, trackA], currentIndex: 1 }, 'library')
  assert.notEqual(s4.queue.tracks, s3.queue.tracks, 'new queue.tracks array triggers remapping')
  assert.equal(s4.queue.tracks[0].id, 2)
  assert.equal(s4.playback.currentTrack.id, 2)
})

test('App gates interface bridge and MutationObserver and avoids root store subscriptions', () => {
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
  const appMain = app.slice(app.indexOf('export default function App()'))

  assert.ok(appMain.includes('useInterfaceBridge(navigateInterface, viewRoute(view), isProgrammedInterfaceActive)'))
  assert.match(appMain, /if \(!showProgrammedInterface\) \{\s*void window\.api\.interfaces\.setGuestVisible\(false\)\.catch\(\(\) => \{\}\)\s*return\s*\}/)
  assert.ok(!appMain.includes('useActivityCenterStore(s => s.items)'), 'App root must not subscribe to activity items array')
  assert.ok(!appMain.includes('useListPrefsStore(s => s.listPrefs)'), 'App root must not subscribe to full listPrefs map')
  assert.ok(appMain.includes("shell.style.setProperty('--gl-sb-pref'"), 'sidebar drag should mutate CSS variable directly')
  assert.ok(appMain.includes("lyricsPaneEl?.style.setProperty('--lyrics-side-w'"), 'lyrics drag should mutate CSS variable directly')
  assert.ok(appMain.includes('window.requestAnimationFrame'), 'window resize should be rAF-throttled')
  assert.ok(
    appMain.includes('[viewAlbum, viewAlbumArtworkPath, viewAlbumFallbackTint, albumBorrowedTint]'),
    'album tint effect must not depend unconditionally on nowTrack',
  )
})

test('queueStore gates gapless preload window before selectNextIndex and exports useQueueNextTrack', () => {
  const queueStore = readFileSync(new URL('../stores/queueStore.ts', import.meta.url), 'utf8')
  const subStart = queueStore.indexOf('usePlaybackStore.subscribe(')
  const subEnd = queueStore.indexOf('onGaplessFired', subStart)
  const subBlock = queueStore.slice(subStart, subEnd)

  assert.ok(
    subBlock.indexOf('shouldPreloadUpcomingTrack(') < subBlock.indexOf('selectNextIndex('),
    'shouldPreloadUpcomingTrack must gate selectNextIndex so shuffle does not scan O(Q) every 250ms',
  )
  assert.ok(queueStore.includes('export function useQueueNextTrack(): Track | null'))
})

test('InterfaceRuntime early-returns updateState without view and streams artwork asynchronously', () => {
  const runtime = readFileSync(new URL('../../../main/interfaces/InterfaceRuntime.ts', import.meta.url), 'utf8')
  const updateStart = runtime.indexOf('updateState(snapshot: unknown)')
  const updateEnd = runtime.indexOf('private guestState()', updateStart)
  const updateBlock = runtime.slice(updateStart, updateEnd)

  assert.ok(
    updateBlock.indexOf('if (!this.view || this.view.webContents.isDestroyed()) return') < updateBlock.indexOf('boundedJson('),
    'updateState must return before boundedJson when no active guest view exists',
  )
  assert.ok(!runtime.includes('statSync') && !runtime.includes('readFileSync'), 'InterfaceRuntime must not block main with sync fs reads')
  assert.ok(runtime.includes('createReadStream') && runtime.includes('await stat('), 'InterfaceRuntime should stream artwork via async fs')
})
