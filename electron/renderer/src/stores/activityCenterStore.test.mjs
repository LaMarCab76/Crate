import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  ACTIVITY_MAX_ITEMS,
  ACTIVITY_STORAGE_KEY,
  activityActionIdsFor,
  activityFromAppUpdateState,
  activityFromDuplicateProgress,
  activityFromDuplicateSummary,
  activityFromFolderCleanupEvent,
  folderCleanupActivityId,
  activityFromUnknownVolume,
  activityProgress,
  duplicateSummaryReadState,
  flushPersistedActivityCenterState,
  hydrateActivityItems,
  isActiveActivityStatus,
  primaryActivityActionIdFor,
  reconcileFolderCleanupActivities,
  resolveDeviceArtworkOptimizationActivity,
  resolveDeviceSyncActivityDiscarded,
  shouldShowDuplicateProgressActivity,
  shouldShowDuplicateSummaryActivity,
  shouldShowLibraryActivity,
  syncUnknownVolumeActivities,
  upsertActivityItem,
  useActivityCenterStore,
} from './activityCenterStore.ts'

function baseActivity(id, status = 'running', updatedAt = 1000) {
  return {
    id,
    category: 'devices',
    status,
    title: id,
    detail: null,
    progress: null,
    read: false,
    createdAt: updatedAt,
    updatedAt,
    metadata: {},
    actionIds: [],
  }
}

test('upserts progress without duplicating an activity id', () => {
  const first = upsertActivityItem([], {
    id: 'device-sync:1',
    category: 'devices',
    status: 'running',
    title: 'Sync',
    progress: activityProgress(1, 10),
  }, 100)
  const second = upsertActivityItem(first, {
    id: 'device-sync:1',
    category: 'devices',
    status: 'running',
    title: 'Sync',
    progress: activityProgress(3, 10),
  }, 200)

  assert.equal(second.length, 1)
  assert.equal(second[0].progress.percent, 30)
  assert.equal(second[0].createdAt, 100)
  assert.equal(second[0].updatedAt, 200)
})

test('explicit null clears stale activity detail and progress', () => {
  const first = upsertActivityItem([], {
    id: 'duplicates:pending',
    category: 'duplicates',
    status: 'running',
    title: 'Analizando',
    detail: 'Track.flac',
    progress: activityProgress(121, 121),
  }, 100)
  const second = upsertActivityItem(first, {
    id: 'duplicates:pending',
    category: 'duplicates',
    status: 'error',
    title: 'No disponible',
    detail: null,
    progress: null,
  }, 200)

  assert.equal(second[0].detail, null)
  assert.equal(second[0].progress, null)
})

test('normalizes activity progress with a bounded percentage', () => {
  assert.deepEqual(activityProgress(14, 10), {
    completed: 10,
    total: 10,
    percent: 100,
    label: '10/10',
  })
  assert.equal(activityProgress(4, 0).percent, null)
})

test('shows only startup reconciliation in the activity center', () => {
  assert.equal(shouldShowLibraryActivity({}), true, 'direct imports remain visible')
  assert.equal(shouldShowLibraryActivity({ scanReason: 'startup' }), true)

  for (const scanReason of ['watch', 'background', 'manual', 'import']) {
    assert.equal(shouldShowLibraryActivity({ scanReason }), false, `${scanReason} scan should stay quiet`)
  }
})

test('shows duplicate analysis progress only for the initial app pass', () => {
  assert.equal(shouldShowDuplicateProgressActivity({ phase: 'prefiltering', activityOrigin: 'startup' }), true)
  assert.equal(shouldShowDuplicateProgressActivity({ phase: 'complete', activityOrigin: 'startup' }), true)
  assert.equal(shouldShowDuplicateProgressActivity({ phase: 'fingerprinting', activityOrigin: 'background' }), false)
  assert.equal(shouldShowDuplicateProgressActivity({ phase: 'complete', activityOrigin: 'background' }), false)
  assert.equal(shouldShowDuplicateProgressActivity({ phase: 'complete' }), false, 'missing origin fails closed')
  assert.equal(shouldShowDuplicateProgressActivity({ phase: 'error', activityOrigin: 'background' }), true)
})

test('recovers a running startup analysis from summary without surfacing background work', () => {
  assert.equal(shouldShowDuplicateSummaryActivity({ running: true, activityOrigin: 'startup' }), true)
  assert.equal(shouldShowDuplicateSummaryActivity({ running: true, activityOrigin: 'background' }), false)
  assert.equal(shouldShowDuplicateSummaryActivity({ running: true }), false)
  assert.equal(shouldShowDuplicateSummaryActivity({ running: false, activityOrigin: 'background' }), true)
})

test('background duplicate summaries do not re-notify routine changes', () => {
  const previous = {
    ...baseActivity('duplicates:pending', 'warning', 100),
    category: 'duplicates',
    title: 'Posibles temas duplicados',
    detail: 'Hay 2 comparaciones pendientes de revisión.',
    read: true,
  }

  assert.equal(duplicateSummaryReadState(previous, {
    id: 'duplicates:pending',
    category: 'duplicates',
    status: 'warning',
    title: 'Posible tema duplicado',
    detail: 'Hay una comparación pendiente de revisión.',
  }), true)
  assert.equal(duplicateSummaryReadState(previous, {
    id: 'duplicates:pending',
    category: 'duplicates',
    status: 'error',
    title: 'No se completó el análisis de duplicados',
    detail: '1 tema requiere un nuevo intento.',
  }), undefined, 'a new error remains unread and actionable')
})

test('ignores non-actionable update states that would create constant GitHub activity', () => {
  const base = {
    currentVersion: '0.4.2',
    updateVersion: null,
    releaseName: null,
    releaseDate: null,
    releaseNotes: null,
    progress: null,
    error: null,
    lastCheckedAt: null,
    canCheck: false,
    canDownload: false,
    canInstall: false,
  }

  assert.equal(activityFromAppUpdateState({ ...base, status: 'idle' }), null)
  assert.equal(activityFromAppUpdateState({ ...base, status: 'unsupported', error: 'GitHub Releases packaged only' }), null)
  assert.equal(activityFromAppUpdateState({ ...base, status: 'not-available', lastCheckedAt: 100 }), null)
  assert.equal(activityFromAppUpdateState({ ...base, status: 'checking' }).status, 'running')
  assert.equal(activityFromAppUpdateState({ ...base, status: 'available', updateVersion: '0.4.3' }).id, 'app-update')
})

test('hydrates active persisted activities as interrupted warnings', () => {
  const hydrated = hydrateActivityItems([
    baseActivity('running', 'running', 10),
    baseActivity('done', 'success', 20),
  ], 999)

  assert.equal(hydrated.find(item => item.id === 'running')?.status, 'warning')
  assert.equal(hydrated.find(item => item.id === 'running')?.read, false)
  assert.equal(hydrated.find(item => item.id === 'running')?.updatedAt, 999)
  assert.equal(hydrated.find(item => item.id === 'done')?.status, 'success')
})

test('drops interrupted persisted artwork optimization activities during hydration', () => {
  const hydrated = hydrateActivityItems([
    {
      ...baseActivity('device-sync:artwork-1', 'warning', 10),
      title: 'Optimizando artwork',
      progress: activityProgress(44, 93),
      metadata: { activityKind: 'device-artwork-optimization', deviceId: 'dev-1', planId: 'artwork-1' },
    },
    {
      ...baseActivity('device-sync:artwork-2', 'warning', 20),
      title: 'Artwork optimizado',
      progress: activityProgress(93, 93),
      metadata: { activityKind: 'device-artwork-optimization', deviceId: 'dev-1', planId: 'artwork-2' },
    },
  ], 999)

  assert.equal(hydrated.some(item => item.id === 'device-sync:artwork-1'), false)
  assert.equal(hydrated.some(item => item.id === 'device-sync:artwork-2'), true)
})

test('discarded device sync activities stop counting as active work', () => {
  const runningSync = {
    ...baseActivity('device-sync:plan-1', 'running', 100),
    title: 'Sincronizando dispositivo',
    detail: 'Copiando',
    progress: activityProgress(2, 10),
    metadata: { activityKind: 'device-sync', deviceId: 'dev-1', planId: 'plan-1' },
    actionIds: ['open-device-sync'],
  }

  const resolved = resolveDeviceSyncActivityDiscarded([runningSync], 'plan-1', 200)
  const item = resolved[0]

  assert.equal(item.status, 'info')
  assert.equal(isActiveActivityStatus(item.status), false)
  assert.equal(item.title, 'Sync descartada')
  assert.equal(item.detail, 'Sync incompleta descartada.')
  assert.equal(item.progress, null)
  assert.equal(item.updatedAt, 200)
  assert.deepEqual(item.actionIds, ['open-device-sync'])
})

test('completed device artwork optimization activities stop showing as active work', () => {
  const runningArtwork = {
    ...baseActivity('device-sync:plan-artwork', 'running', 100),
    title: 'Optimizando artwork',
    detail: 'Track.flac',
    progress: activityProgress(44, 93),
    metadata: { activityKind: 'device-artwork-optimization', deviceId: 'dev-1', planId: 'plan-artwork' },
    actionIds: ['open-device-sync'],
  }

  const resolved = resolveDeviceArtworkOptimizationActivity(
    [runningArtwork],
    'dev-1',
    'plan-artwork',
    'success',
    'Se optimizaron 49 carátulas.',
    200,
  )
  const item = resolved[0]

  assert.equal(item.status, 'success')
  assert.equal(isActiveActivityStatus(item.status), false)
  assert.equal(item.title, 'Artwork optimizado')
  assert.equal(item.detail, 'Se optimizaron 49 carátulas.')
  assert.deepEqual(item.progress, activityProgress(93, 93))
  assert.equal(item.updatedAt, 200)
  assert.equal(item.metadata.activityKind, 'device-artwork-optimization')
  assert.equal(item.metadata.planId, 'plan-artwork')
})

test('failed device artwork optimization activities stop running and keep progress context', () => {
  const runningArtwork = {
    ...baseActivity('device-sync:plan-artwork', 'running', 100),
    title: 'Optimizando artwork',
    detail: 'Track.flac',
    progress: activityProgress(44, 93),
    metadata: { activityKind: 'device-artwork-optimization', deviceId: 'dev-1', planId: 'plan-artwork' },
    actionIds: ['open-device-sync'],
  }

  const resolved = resolveDeviceArtworkOptimizationActivity(
    [runningArtwork],
    'dev-1',
    'plan-artwork',
    'error',
    'No se pudo escribir el archivo.',
    200,
  )
  const item = resolved[0]

  assert.equal(item.status, 'error')
  assert.equal(isActiveActivityStatus(item.status), false)
  assert.equal(item.title, 'Artwork no optimizado')
  assert.equal(item.detail, 'No se pudo escribir el archivo.')
  assert.deepEqual(item.progress, activityProgress(44, 93))
  assert.equal(item.updatedAt, 200)
})

test('drops persisted non-actionable update activities during hydration', () => {
  const hydrated = hydrateActivityItems([
    {
      ...baseActivity('app-update', 'warning', 10),
      category: 'updates',
      metadata: { activityKind: 'app-update', updateStatus: 'unsupported' },
      detail: 'Las actualizaciones desde GitHub Releases se activan en la app empaquetada.',
    },
    {
      ...baseActivity('real-update', 'info', 20),
      category: 'updates',
      metadata: { activityKind: 'app-update', updateStatus: 'available' },
    },
  ], 999)

  assert.equal(hydrated.some(item => item.id === 'app-update'), false)
  assert.equal(hydrated.some(item => item.id === 'real-update'), true)
})

test('prunes persisted activity history to the latest 100 entries', () => {
  const items = Array.from({ length: ACTIVITY_MAX_ITEMS + 5 }, (_, index) =>
    baseActivity(`item-${index}`, 'success', index),
  )

  const upserted = upsertActivityItem(items, {
    id: 'new',
    category: 'library',
    status: 'success',
    title: 'new',
  }, 1000)

  assert.equal(upserted.length, ACTIVITY_MAX_ITEMS)
  assert.equal(upserted[0].id, 'new')
  assert.equal(upserted.some(item => item.id === 'item-0'), false)
})

test('unknown volume activities expose classification actions and resolve when absent', () => {
  const volume = { rootPath: '/Volumes/DAP', name: 'DAP' }
  const withVolume = syncUnknownVolumeActivities([], [volume], 100)
  const item = withVolume[0]

  assert.deepEqual(activityActionIdsFor(item), ['connect-device', 'add-library', 'ignore-volume', 'open-libraries'])
  assert.equal(item.metadata.rootPath, '/Volumes/DAP')
  assert.equal(item.metadata.pathToken, undefined, 'short-lived path tokens must not be persisted in activities')

  const resolved = syncUnknownVolumeActivities(withVolume, [], 200)
  assert.equal(resolved[0].status, 'success')
  assert.equal(resolved[0].detail, 'Volumen clasificado o desconectado.')
})

test('hydration removes legacy short-lived volume tokens', () => {
  const legacy = {
    ...baseActivity('unknown-volume:/Volumes/DAP', 'warning', 100),
    metadata: {
      activityKind: 'unknown-volume',
      rootPath: '/Volumes/DAP',
      pathToken: 'expired-token-that-must-not-survive',
    },
  }

  const [hydrated] = hydrateActivityItems([legacy], 200)
  assert.equal(hydrated.metadata.rootPath, '/Volumes/DAP')
  assert.equal(hydrated.metadata.pathToken, undefined)
})

test('primary activity actions navigate to the matching app section', () => {
  const unknownVolume = upsertActivityItem([], activityFromUnknownVolume({ rootPath: '/Volumes/DAP', name: 'DAP' }), 100)[0]
  const fallback = {
    ...baseActivity('custom', 'info', 100),
    category: 'library',
    actionIds: ['connect-device', 'open-import'],
  }

  assert.equal(primaryActivityActionIdFor(unknownVolume), 'open-libraries')
  assert.equal(primaryActivityActionIdFor(fallback), 'open-import')
})

test('primary activity actions prefer contextual device and lyrics destinations', () => {
  assert.equal(primaryActivityActionIdFor({
    ...baseActivity('lyrics', 'running', 100),
    category: 'lyrics',
    metadata: { activityKind: 'lyrics-selection' },
  }), 'open-lyrics-settings')
  assert.equal(primaryActivityActionIdFor({
    ...baseActivity('sync', 'running', 100),
    category: 'devices',
    metadata: { activityKind: 'device-sync', deviceId: 'dev-1' },
  }), 'open-device-sync')
  assert.equal(primaryActivityActionIdFor({
    ...baseActivity('scan', 'running', 100),
    category: 'devices',
    metadata: { activityKind: 'device-scan', deviceId: 'dev-1' },
  }), 'open-device')
})

test('duplicate summary exposes one stable, actionable warning', () => {
  const item = activityFromDuplicateSummary({
    pendingCount: 3,
    analyzedCount: 30,
    queuedCount: 0,
    running: false,
    dismissedCount: 2,
    staleCount: 0,
    analyzingCount: 0,
    failedCount: 0,
    lastAnalyzedAt: null,
  })

  assert.equal(item.id, 'duplicates:pending')
  assert.equal(item.category, 'duplicates')
  assert.equal(item.status, 'warning')
  assert.deepEqual(item.actionIds, ['open-duplicates'])
  assert.equal(primaryActivityActionIdFor({
    ...baseActivity(item.id, item.status, 100),
    ...item,
    progress: item.progress ?? null,
    detail: item.detail ?? null,
    metadata: item.metadata ?? {},
    actionIds: item.actionIds ?? [],
  }), 'open-duplicates')
})

test('duplicate progress keeps the activity id stable and maps completion', () => {
  const progress = activityFromDuplicateProgress({
    phase: 'fingerprinting',
    completed: 4,
    total: 10,
    message: 'Track.flac',
  })
  const complete = activityFromDuplicateProgress({ phase: 'complete', completed: 10, total: 10 })

  assert.equal(progress.id, 'duplicates:pending')
  assert.equal(progress.status, 'running')
  assert.equal(progress.progress.percent, 40)
  assert.equal(complete.status, 'success')
})

test('duplicate native blocker is one explicit system error with no stale track count or progress', () => {
  const item = activityFromDuplicateSummary({
    pendingCount: 0,
    analyzedCount: 0,
    queuedCount: 0,
    running: false,
    dismissedCount: 0,
    staleCount: 0,
    analyzingCount: 0,
    failedCount: 0,
    lastAnalyzedAt: null,
    blocker: {
      code: 'native_component_missing',
      message: 'Falta Chromaprint 1.6.0. Las pistas no presentan errores.',
      retryable: false,
      requiresRestart: true,
      component: 'Chromaprint',
      version: '1.6.0',
    },
  })

  assert.equal(item.id, 'duplicates:pending')
  assert.equal(item.status, 'error')
  assert.equal(item.progress, null)
  assert.match(item.title, /componente/i)
  assert.match(item.detail, /Chromaprint 1\.6\.0/)
  assert.doesNotMatch(item.detail, /temas? requieren/i)

  const running = upsertActivityItem([], activityFromDuplicateProgress({
    phase: 'fingerprinting',
    completed: 121,
    total: 121,
  }), 100)
  const blocked = upsertActivityItem(running, item, 200)
  assert.equal(blocked[0].progress, null, 'blocked summary must clear the previous 121/121 bar')
})

test('disconnected duplicate root waits without disabling a same-process retry', () => {
  const blocker = {
    code: 'local_library_unavailable',
    message: 'La biblioteca “02 - Biblioteca” no está conectada. Volvé a analizar.',
    retryable: true,
    requiresRestart: false,
    affectedFolders: [{
      folderId: 7,
      name: '02 - Biblioteca',
      path: '/Volumes/H2-SD/02 - Biblioteca',
      state: 'unavailable',
    }],
  }
  const summaryItem = activityFromDuplicateSummary({
    pendingCount: 0,
    analyzedCount: 0,
    queuedCount: 0,
    running: false,
    dismissedCount: 0,
    staleCount: 0,
    analyzingCount: 0,
    failedCount: 0,
    lastAnalyzedAt: null,
    blocker,
  })
  const progressItem = activityFromDuplicateProgress({
    phase: 'error',
    completed: 0,
    total: 203,
    message: blocker.message,
    blocker,
  })

  assert.equal(summaryItem.status, 'waiting')
  assert.equal(summaryItem.title, 'Biblioteca desconectada')
  assert.equal(summaryItem.progress, null)
  assert.equal(progressItem.status, 'waiting')
  assert.equal(progressItem.progress, null)
})

test('duplicate error progress never renders a misleading zero progress bar', () => {
  const item = activityFromDuplicateProgress({
    phase: 'error',
    completed: 0,
    total: 0,
    message: 'Falta Chromaprint.',
  })
  assert.equal(item.status, 'error')
  assert.equal(item.progress, null)
  assert.match(item.title, /no disponible/i)
})

test('unknown volume adapter keeps action metadata stable', () => {
  const item = upsertActivityItem([], activityFromUnknownVolume({ rootPath: '/Volumes/New', name: 'New' }), 100)[0]

  assert.equal(item.category, 'devices')
  assert.equal(item.status, 'warning')
  assert.deepEqual(item.actionIds, ['connect-device', 'add-library', 'ignore-volume', 'open-libraries'])
})

function folderCleanupProposal(id, overrides = {}) {
  return {
    id,
    scope: 'device',
    origin: 'device-sync',
    rootLabel: 'iPod',
    folderId: null,
    deviceId: 'dev-1',
    folders: [{ relativePath: 'Artist/Album', images: ['cover.jpg'], playlists: [], lyrics: ['01.lrc'], otherCount: 0 }],
    createdAt: '2026-10-14T10:00:00.000Z',
    ...overrides,
  }
}

test('folder cleanup proposals ask with explicit buttons and never delete on row click', () => {
  const item = upsertActivityItem([], activityFromFolderCleanupEvent({ kind: 'proposed', proposal: folderCleanupProposal('p1') }), 100)[0]

  assert.equal(item.id, folderCleanupActivityId('p1'))
  assert.equal(item.category, 'devices')
  assert.equal(item.status, 'warning')
  assert.deepEqual(item.actionIds, ['confirm-folder-cleanup', 'keep-folder-cleanup'])
  assert.equal(item.metadata.folderCleanupId, 'p1')
  assert.match(item.detail, /Artist\/Album/)
  assert.match(item.detail, /1 imagen, 1 letra/)
  assert.equal(primaryActivityActionIdFor(item), null)
})

test('resolving a folder cleanup proposal removes its buttons', () => {
  let items = upsertActivityItem([], activityFromFolderCleanupEvent({ kind: 'proposed', proposal: folderCleanupProposal('p1') }), 100)
  items = upsertActivityItem(items, activityFromFolderCleanupEvent({
    kind: 'resolved',
    proposalId: 'p1',
    scope: 'device',
    resolution: 'deleted',
    message: 'Se borró Artist/Album.',
  }), 200)

  assert.equal(items.length, 1)
  assert.equal(items[0].status, 'success')
  assert.deepEqual(items[0].actionIds, [])
  assert.equal(items[0].detail, 'Se borró Artist/Album.')
})

test('removed folders and device trash purges are announced as resolved activities', () => {
  const removed = activityFromFolderCleanupEvent({
    kind: 'removed',
    id: 'r1',
    scope: 'library',
    origin: 'track-trash',
    rootLabel: 'Música',
    deviceId: null,
    folderId: 3,
    folders: ['A', 'B', 'C', 'D'],
  })
  assert.equal(removed.category, 'library')
  assert.equal(removed.status, 'success')
  assert.equal(removed.title, '4 carpetas vacías borradas')
  assert.equal(removed.detail, 'Música · A, B, C y 1 más')

  const purge = activityFromFolderCleanupEvent({
    kind: 'device-trash-purged',
    id: 't1',
    deviceId: 'dev-1',
    deviceName: 'iPod',
    files: 12,
    bytes: 50 * 1024 * 1024,
    retentionDays: 15,
  })
  assert.equal(purge.category, 'devices')
  assert.match(purge.detail, /12 archivos \(50 MB\).*15 días/)
})

test('reconciling folder cleanup activities expires answered questions and restores pending ones', () => {
  let items = upsertActivityItem([], activityFromFolderCleanupEvent({ kind: 'proposed', proposal: folderCleanupProposal('gone') }), 100)
  items = reconcileFolderCleanupActivities(items, [folderCleanupProposal('pending')], 500)

  const gone = items.find(item => item.id === folderCleanupActivityId('gone'))
  const pending = items.find(item => item.id === folderCleanupActivityId('pending'))
  assert.equal(gone.status, 'info')
  assert.deepEqual(gone.actionIds, [])
  assert.deepEqual(pending.actionIds, ['confirm-folder-cleanup', 'keep-folder-cleanup'])
})

test('activity center debounces localStorage writes and flushes on demand / pagehide', () => {
  const prevWindow = globalThis.window
  const writes = []
  const listeners = new Map()
  const storage = new Map()
  globalThis.window = {
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => {
        writes.push({ key, value })
        storage.set(key, value)
      },
      removeItem: key => storage.delete(key),
    },
    addEventListener: (event, fn) => listeners.set(event, fn),
    removeEventListener: event => listeners.delete(event),
  }
  try {
    useActivityCenterStore.setState({ items: [], open: false, pinned: false, fullscreen: false })
    for (let i = 1; i <= 5; i++) {
      useActivityCenterStore.getState().upsert({
        id: 'import:1',
        category: 'library',
        status: 'running',
        title: 'Import',
        progress: activityProgress(i, 5),
      })
    }
    assert.equal(writes.length, 0, 'rapid upserts must not write synchronously to localStorage')
    assert.ok(listeners.has('beforeunload') && listeners.has('pagehide'), 'unload flush listeners should be registered')

    flushPersistedActivityCenterState()
    assert.equal(writes.length, 1, 'flushing writes one coalesced snapshot')
    const saved = JSON.parse(storage.get(ACTIVITY_STORAGE_KEY))
    assert.equal(saved.items[0].progress.completed, 5)
  } finally {
    flushPersistedActivityCenterState()
    useActivityCenterStore.setState({ items: [], open: false, pinned: false, fullscreen: false })
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})
