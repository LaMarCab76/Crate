import { app, dialog, shell } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, existsSync } from 'node:fs'
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  unlink,
  writeFile,
  utimes,
} from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { hostname, platform, tmpdir, userInfo } from 'node:os'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { getDatabase } from '../db/database'
import { getRepos } from '../db/repositories'
import { getFolderWatcher } from '../library/FolderWatcher'
import { getImportService } from '../library/ImportService'
import { isLibraryLocationMigrationLocked } from '../library-migration/locationLocks'
import { getPathAuthorizationService } from '../security/PathAuthorizationService'
import { readTrackMetadata } from '../library/MetadataExtractor'
import { broadcast } from '../ipc/events'
import { createThrottledBroadcaster, type ThrottledBroadcaster } from '../ipc/throttle'
import {
  optimizeEmbeddedArtwork,
  probeEmbeddedArtwork,
  type EmbeddedArtworkProbe,
  type EmbeddedArtworkProbePicture,
} from './ArtworkOptimizer'
import {
  assertOptimizedArtworkWithinLimit,
  artworkOptimizationTempPath,
  countProcessedArtworkSteps,
  hasArtworkOverLimit,
  shouldYieldArtworkAnalysis,
} from './artworkOptimizationGuards'
import { resolveArtworkOptimizationFiles } from './artworkOptimizeSelection'
import { classifyArtwork } from './artworkOptimizeDecision'
import {
  applyPendingTrackAlbumMovesToPlan,
  type TrackAlbumMoveRow,
} from './albumMoveSyncPlan'
import { scanRockboxThemes } from './RockboxThemeScanner'
import {
  isRockboxIgnoredEntryName,
  isRockboxIgnoredRelativePath,
} from './rockboxIgnoredFiles.ts'
import { trackFingerprint } from './trackFingerprint'
import { mergeLibraryStateBaseline } from './libraryStateBaseline'
import {
  duplicateDeletionVerificationTracks,
  encodeDuplicateDeletionFingerprint,
  reconcileDuplicateDeletionIntents,
  type DuplicateDeletionIntentLike,
} from './duplicateDeletionSync'
import { fingerprintDigest, type FingerprintProvider } from '../duplicates/fingerprint'
import {
  FfmpegChromaprintPcmDecoder,
  ChromaprintFingerprintProvider,
  DefaultChromaprintSourceResolver,
} from '../duplicates/native'
import { sidecarPathFor } from '../lyrics/providers/SidecarLrcProvider'
import { sanitizeLegacyDeviceSyncJournal } from './deviceSyncJournalSanitizer'
import {
  appendSyncJournalEvents,
  removeSyncJournalEvents,
  replaySyncJournalEventsFile,
  type SyncJournalEvent,
} from './deviceSyncJournalLog'
import {
  canJoinActiveDeviceScan,
  collectDeviceAudioFiles,
  DEVICE_AUDIO_EXTENSIONS,
  DEVICE_SCAN_METADATA_CONCURRENCY,
  scanDeviceAudioTree,
  type DeviceScanRequestIdentity,
  type DeviceScanTrackMetadata,
  type DeviceScanInternalResult,
} from './deviceScanCore'
import { clampDeviceArtworkEdge } from '@shared/constants/device-sync'
import { getOneDriveClient } from '../cloud/OneDriveClient'
import { resolveCloudLoadOptions } from '../cloud/cloudTrackRef'
import { cloudDeviceRelativePath } from './cloudDeviceRelativePath'
import { withCloudSourceTempFile } from './cloudSourceTempFile'
import { requireRegisteredLocalLibraryPath } from './pcTargetLibrary'
import { DEVICE_TRASH_RETENTION_DAYS, DeviceTrashBatch, purgeExpiredDeviceTrash } from './deviceTrash'
import {
  confirmFolderRemoval,
  folderRecoverableFiles,
  pruneEmptyFolders,
  removeJunkAndEmptyDirectories,
  type ConfirmFolderRemovalResult,
  type FolderRemover,
} from '../folder-cleanup/emptyFolders'
import { getFolderCleanupService } from '../folder-cleanup/FolderCleanupService'
import type { FolderCleanupProposal } from '@shared/types/folder-cleanup'
import { computerTerms, desktopPlatform } from '@shared/utils/computerTerms'
import type { DbTrack } from '@shared/types/db'
import type { PickFolderResult } from '@shared/types/ipc-contract'
import type {
  ArtworkStatus,
  DeviceAlbumSummary,
  DeviceArtworkAnalysisItem,
  DeviceArtworkAnalysisResult,
  DeviceArtworkAnalysisSummary,
  DeviceArtworkOptimizationSelection,
  DeviceArtworkOptimizationSummary,
  DeviceArtistSummary,
  DeviceCandidate,
  DeviceConnectPayload,
  DeviceCapacitySummary,
  DeviceJournalStatus,
  DeviceLibraryOptions,
  DeviceLibraryResult,
  DeviceMusicRootPickResult,
  DeviceRootReference,
  DeviceOverviewResult,
  DevicePlaylistSummary,
  DevicePendingJournal,
  DevicePortableState,
  DeviceRecord,
  DeviceScanResult,
  DeviceScanProgressEvent,
  DeviceSyncApplySelection,
  DeviceSettingsUpdate,
  DeviceStorageSummary,
  DeviceSyncAction,
  DeviceSyncActionKind,
  DeviceSyncApplyResult,
  DeviceSyncBase,
  DeviceSyncFailure,
  DeviceSyncMode,
  DeviceSyncPhase,
  DeviceSyncPlan,
  DeviceSyncPlanRequest,
  DeviceSyncPlanSummary,
  DeviceTrack,
  DeviceUnknownVolume,
  DeviceVersionInfo,
  DeviceVolumeSnapshot,
  PcTrack,
  RockboxThemeDeleteFileResult,
  RockboxThemeDeleteResult,
  RockboxThemeInstallResult,
  RockboxThemeInstallSourceResult,
  RockboxThemeLibraryResult,
} from '@shared/types/device-sync'

const COMPUTER = computerTerms(desktopPlatform(platform()))

const APP_STATE_DIR = '.crate'
const ROCKBOX_DIR = '.rockbox'
const JOURNAL_DIR = 'journals'
const MACHINE_ID_FILE = 'machine-id'
const IGNORED_VOLUMES_SETTINGS_FILE = 'device-ignored-volumes.json'
const IGNORED_VOLUMES_SETTINGS_VERSION = 1
const DEVICE_STATE_VERSION = 1
const DEFAULT_SYNC_MODE: DeviceSyncMode = 'bidirectional_safe'
const VOLUME_MONITOR_INTERVAL_MS = 5000
const TEXT_PROBE_LIMIT = 16 * 1024
const MAX_YAML_BYTES = 8 * 1024 * 1024
const MAX_JOURNAL_STEPS = 100_000
const EMPTY_DEVICE_VERSIONS: DeviceVersionInfo = {
  crateStateVersion: null,
  machineStateVersion: null,
  rockboxVersion: null,
  firmwareVersion: null,
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

const PLAYLIST_EXTENSIONS = new Set(['.m3u', '.m3u8'])
const ROCKBOX_TOP_LEVEL_DIRS = new Set(['themes', 'wps', 'fonts', 'icons', 'backdrops'])
const ROCKBOX_SKIN_EXTENSIONS = new Set(['.wps', '.sbs', '.fms', '.rwps', '.rsbs', '.rfms'])
const ROCKBOX_ASSET_EXTENSIONS = new Set([
  '.bmp', '.png', '.jpg', '.jpeg', '.gif',
  '.fnt', '.gc', '.ico', '.icons', '.colours', '.colors',
])

const ROCKBOX_VERSION_FILES = [
  ['.rockbox', 'rockbox-info.txt'],
  ['.rockbox', 'version.txt'],
  ['.rockbox', 'build-info.txt'],
  ['rockbox-info.txt'],
]

const FIRMWARE_VERSION_FILES = [
  ['version.ini'],
  ['VERSION.INI'],
  ['version.txt'],
  ['VERSION.TXT'],
  ['firmware.version'],
  ['firmware.txt'],
]

interface DeviceRow {
  id: string
  name: string
  root_path: string
  music_root: string
  sync_mode: DeviceSyncMode
  sync_base: DeviceSyncBase
  pc_target_path: string
  artwork_max_edge: number
  has_rockbox: number
  track_count: number
  created_at: string
  last_seen_at: string
  last_scan_at: string | null
  last_sync_at: string | null
}

interface DeviceDuplicateDeletionRow {
  id: string
  device_id: string
  sync_key: string
  relative_path: string
  expected_fingerprint: string
  status: 'pending' | 'applied' | 'conflict'
}

export interface PreparedDuplicateDeviceIntent {
  deviceId: string
  syncKey: string
  relativePath: string
  expectedFingerprint: string
}

interface DeviceYaml {
  version: number
  appName: string
  deviceId: string
  name: string
  musicRoot: string
  defaultSyncMode: DeviceSyncMode
  artworkMaxEdge?: number
  linkedMachineIds: string[]
  createdAt: string
  updatedAt: string
}

interface MachineYaml {
  version: number
  machineId: string
  hostname: string
  platform: string
  pcTargetPath: string
  // Mode and conflict base this PC used for sync, recorded so the device keeps a
  // per-machine history of how each connected PC synced. Optional for forward
  // compat with machine files written before these fields existed.
  syncMode?: DeviceSyncMode
  syncBase?: DeviceSyncBase
  firstLinkedAt: string
  lastSeenAt: string
  lastSyncAt: string | null
}

interface SnapshotTrack {
  relativePath: string
  fingerprint: string
  fileSize: number | null
  dateModified: string | null
  title: string
  artist: string
  album: string
  duration?: number
  format?: string
  albumArtist?: string | null
}

interface LibraryStateYaml {
  version: number
  updatedAt: string
  machineId: string
  pc: {
    trackCount: number
    tracks: Record<string, SnapshotTrack>
  }
  device: {
    trackCount: number
    tracks: Record<string, SnapshotTrack>
  }
}

type ScanInternalResult = DeviceScanInternalResult

interface CachedPlan {
  plan: DeviceSyncPlan
  deviceRoot: string
  deviceMusicRoot: string
  deviceFiles: string[]
  expiresAt: number
}

interface ActiveDeviceScan {
  promise: Promise<ScanInternalResult>
  progress: boolean
  lastProgress: DeviceScanProgressEvent | null
  request: DeviceScanRequestIdentity
}

const PLAN_CACHE_TTL_MS = 30 * 60 * 1000
const PLAN_CACHE_MAX_ENTRIES = 10

type JournalStepStatus = 'pending' | 'running' | 'completed' | 'failed'
type JournalStepOutcome = 'applied' | 'optimized' | 'skipped'

interface SyncJournalStep {
  id: string
  kind: DeviceSyncActionKind | 'optimize_artwork'
  relativePath: string
  sourcePath: string | null
  destinationPath: string | null
  status: JournalStepStatus
  outcome?: JournalStepOutcome
  error?: string
  startedAt?: string
  completedAt?: string
  bytesSaved?: number
}

interface SyncJournalYaml {
  version: number
  kind: 'device-sync'
  id: string
  runId: string
  status: DeviceJournalStatus
  phase: DeviceSyncPhase | null
  plan: DeviceSyncPlan
  writeCompleteState?: boolean
  deviceRoot: string
  deviceMusicRoot: string
  startedAt: string
  updatedAt: string
  completedAt?: string
  eventsEpoch?: string
  actions: SyncJournalStep[]
  artwork: SyncJournalStep[]
  pcTargetImported?: boolean
  result?: DeviceSyncApplyResult
}

interface PendingJournalEntry {
  path: string
  journal: SyncJournalYaml
  trusted: boolean
}

interface DeviceCopyArtworkOutcome {
  optimized: boolean
  bytesSaved: number
}

interface StagedDeviceCopy {
  path: string
  outcome: DeviceCopyArtworkOutcome
  cleanup: () => Promise<void>
}

interface ApplyActionResult {
  deviceArtwork?: DeviceCopyArtworkOutcome
}

interface RockboxInstallFile {
  sourcePath: string
  destinationRelativePath: string
  themeName: string | null
}

interface PersistedIgnoredVolumes {
  version?: number
  ignoredUnknownRoots?: unknown[]
}

function nowIso(): string {
  return new Date().toISOString()
}

function parseTimeMs(value: string | null): number {
  return value == null ? Number.NaN : Date.parse(value)
}

function isFiniteTime(value: string | null): number {
  const time = parseTimeMs(value)
  return Number.isFinite(time) ? time : Number.NaN
}

function toPosixRelative(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/')
}

function fromPosix(root: string, relPath: string): string {
  return join(root, ...relPath.split('/').filter(Boolean))
}

function keyForRelativePath(relPath: string): string {
  return relPath
    .split('/')
    .filter(Boolean)
    .join('/')
    .normalize('NFC')
    .toLowerCase()
}

function isCloudSourcePath(path: string): boolean {
  return path.startsWith('onedrive://')
}

function buildReusableDeviceTrackMetadata(state: LibraryStateYaml | null): Map<string, DeviceScanTrackMetadata> {
  const out = new Map<string, DeviceScanTrackMetadata>()
  if (!state?.device?.tracks) return out
  for (const value of Object.values(state.device.tracks)) {
    if (!value?.relativePath || typeof value.relativePath !== 'string') continue
    if (!value.title || typeof value.title !== 'string') continue
    if (typeof value.artist !== 'string') continue
    if (typeof value.album !== 'string') continue
    if (typeof value.fingerprint !== 'string') continue
    if (typeof value.duration !== 'number' || !Number.isFinite(value.duration)) continue
    if (typeof value.format !== 'string' || value.format.trim().length === 0) continue

    const relPath = value.relativePath
    const key = keyForRelativePath(relPath)
    out.set(key, {
      title: value.title,
      artist: value.artist,
      album: value.album,
      albumArtist: value.albumArtist ?? null,
      duration: value.duration,
      format: value.format,
      fileSize: value.fileSize,
      dateModified: value.dateModified,
    })
  }
  return out
}

function isUsableLibraryState(state: LibraryStateYaml | null): state is LibraryStateYaml {
  if (!state) return false
  if (typeof state.version !== 'number') return false
  if (!state.pc || !state.device) return false
  if (!state.pc.tracks || Array.isArray(state.pc.tracks)) return false
  if (!state.device.tracks || Array.isArray(state.device.tracks)) return false
  const pcTrackCount = Object.keys(state.pc.tracks).length
  const deviceTrackCount = Object.keys(state.device.tracks).length
  return state.pc.trackCount === pcTrackCount && state.device.trackCount === deviceTrackCount
}

function tracksChangedSince(tracks: Array<{ key: string, dateModified: string | null }>, changedSinceMs: number): Set<string> {
  const out = new Set<string>()
  if (!Number.isFinite(changedSinceMs)) return out
  for (const track of tracks) {
    const value = isFiniteTime(track.dateModified)
    if (Number.isFinite(value) && value > changedSinceMs) out.add(track.key)
  }
  return out
}

function idForValue(value: string): string {
  const normalized = value.normalize('NFC')
  const slug = keyForRelativePath(normalized).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item'
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 10)
  return `${slug}-${digest}`
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertInside(parent: string, child: string): void {
  if (!isInside(parent, child)) {
    throw new Error(`Refusing to operate outside ${parent}`)
  }
}

async function assertNoSymlinkTraversal(parent: string, child: string): Promise<void> {
  const root = resolve(parent)
  const target = resolve(child)
  assertInside(root, target)

  const rootInfo = await lstat(root)
  if (rootInfo.isSymbolicLink()) throw new Error(`Refusing symlink root: ${root}`)
  const realRoot = await realpath(root)
  const rel = relative(root, target)
  let cursor = root
  for (const segment of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, segment)
    try {
      const info = await lstat(cursor)
      if (info.isSymbolicLink()) throw new Error(`Refusing symlink path component: ${cursor}`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break
      throw err
    }
  }

  if (existsSync(target)) {
    const realTarget = await realpath(target)
    assertInside(realRoot, realTarget)
  }
}

function sanitizeFolderName(value: string): string {
  return value
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80)
    || 'Device'
}

function sanitizeThemeName(value: string): string {
  return sanitizeFolderName(value).replace(/\.(cfg|wps|sbs|fms|rwps|rsbs|rfms)$/i, '') || 'Theme'
}

function sanitizeMusicRoot(value: string | undefined | null): string {
  const raw = (value ?? '.').trim() || '.'
  const normalized = raw.split('\\').join('/').replace(/^\/+/, '')
  if (normalized === '.') return '.'
  if (normalized.split('/').some(part => part === '..')) {
    throw new Error('Invalid music root')
  }
  return normalized
}

function validateSyncMode(value: unknown): DeviceSyncMode {
  if (value === 'pc_to_device' || value === 'device_to_pc' || value === 'bidirectional_safe') {
    return value
  }
  return DEFAULT_SYNC_MODE
}

function validateSyncBase(value: unknown): DeviceSyncBase {
  if (value === 'pc' || value === 'device' || value === 'review') {
    return value
  }
  return 'review'
}

function snapshotFromTracks<T extends DeviceTrack>(tracks: T[]): Record<string, SnapshotTrack> {
  const out: Record<string, SnapshotTrack> = {}
  for (const track of tracks) {
    out[track.key] = {
      relativePath: track.relativePath,
      fingerprint: track.fingerprint,
      fileSize: track.fileSize,
      dateModified: track.dateModified,
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
      format: track.format,
      albumArtist: track.albumArtist,
    }
  }
  return out
}

function summaryFor(actions: DeviceSyncAction[], pcBefore: number, deviceBefore: number): DeviceSyncPlanSummary {
  let pcAfter = pcBefore
  let deviceAfter = deviceBefore
  let bytesToCopy = 0
  const count = (kind: DeviceSyncActionKind) => actions.filter(a => a.kind === kind).length

  for (const action of actions) {
    switch (action.kind) {
      case 'copy_pc_to_device':
        deviceAfter += 1
        bytesToCopy += action.bytes
        break
      case 'copy_device_to_pc':
        pcAfter += 1
        bytesToCopy += action.bytes
        break
      case 'replace_device':
      case 'replace_pc':
        bytesToCopy += action.bytes
        break
      case 'delete_device':
        deviceAfter = Math.max(0, deviceAfter - 1)
        break
      case 'delete_pc':
        pcAfter = Math.max(0, pcAfter - 1)
        break
      case 'skip_conflict':
        break
    }
  }

  return {
    pcBefore,
    deviceBefore,
    pcAfter,
    deviceAfter,
    copyPcToDevice: count('copy_pc_to_device'),
    copyDeviceToPc: count('copy_device_to_pc'),
    replaceDevice: count('replace_device'),
    replacePc: count('replace_pc'),
    deleteDevice: count('delete_device'),
    deletePc: count('delete_pc'),
    conflicts: count('skip_conflict'),
    bytesToCopy,
  }
}

// Async existence check: routes the (potentially slow) syscall through the libuv
// threadpool instead of blocking the main event loop. Use this on any path that
// can live on an external/sleeping drive so the spin-up wait doesn't freeze the app.
async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function readYamlFile<T>(path: string): Promise<T | null> {
  if (!(await pathExists(path))) return null
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > MAX_YAML_BYTES) {
      throw new Error(`YAML file is not a regular file or exceeds ${MAX_YAML_BYTES} bytes`)
    }
    return parseYaml(await readFile(path, 'utf8')) as T
  } catch (err) {
    console.warn(`[devices] failed to read ${path}:`, (err as Error).message)
    return null
  }
}

async function readTextProbeAsync(path: string): Promise<string | null> {
  if (!(await pathExists(path))) return null
  try {
    return (await readFile(path, 'utf8')).slice(0, TEXT_PROBE_LIMIT)
  } catch {
    return null
  }
}

function compactVersionLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 120)
}

function extractVersionFromText(text: string, fallbackNeedle?: RegExp): string | null {
  const lines = text
    .split(/\r?\n/)
    .map(line => compactVersionLine(line))
    .filter(Boolean)

  for (const line of lines) {
    const match = line.match(/^(?:rockbox\s*)?(?:version|revision|build|firmware|fw)\s*[:=]\s*(.+)$/i)
    if (match?.[1]) return compactVersionLine(match[1])
  }

  if (fallbackNeedle) {
    const found = lines.find(line => fallbackNeedle.test(line))
    if (found) return found
  }

  return lines[0] ?? null
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorCode(err: unknown): string | null {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

function isPortableWriteError(err: unknown): boolean {
  const code = errorCode(err)
  return code === 'EPERM' || code === 'EACCES' || code === 'EROFS' || code === 'ENOSPC'
}

async function writeYamlFile(path: string, payload: unknown): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(tmp, stringifyYaml(payload), 'utf8')
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => undefined)
    throw err
  }
}

function emptyArtworkSummary(): DeviceArtworkOptimizationSummary {
  return {
    scanned: 0,
    optimized: 0,
    skipped: 0,
    failed: 0,
    bytesSaved: 0,
  }
}

function emptyStorageSummary(error: string | null = null): DeviceStorageSummary {
  return {
    totalBytes: 0,
    usedBytes: 0,
    freeBytes: 0,
    musicBytes: 0,
    rockboxBytes: 0,
    otherBytes: 0,
    scannedAt: nowIso(),
    error,
  }
}

function emptyCapacitySummary(error: string | null = null): DeviceCapacitySummary {
  return {
    totalBytes: 0,
    usedBytes: 0,
    freeBytes: 0,
    scannedAt: nowIso(),
    error,
  }
}

export class DeviceSyncService {
  private planCache = new Map<string, CachedPlan>()
  private activeDeviceScans = new Map<string, ActiveDeviceScan>()
  private activeDeviceMutations = new Set<string>()
  private ignoredUnknownRoots = new Set<string>()
  private ignoredUnknownRootsLoaded = false
  private portableStateCache = new Map<string, DevicePortableState>()
  private deviceVersionsCache = new Map<string, {
    rootPath: string
    hasRockbox: number
    versions: DeviceVersionInfo
  }>()
  private deviceVersionsEpoch = new Map<string, number>()
  private deviceVersionsGlobalEpoch = 0
  private lastMountedRootsKey: string | null = null
  private volumeMonitorTimer: ReturnType<typeof setInterval> | null = null
  private lastVolumeSignature = ''
  private readonly duplicateDeviceFingerprintProvider: FingerprintProvider =
    new ChromaprintFingerprintProvider(
      new DefaultChromaprintSourceResolver(),
      new FfmpegChromaprintPcmDecoder(),
    )

  private async withDeviceMutation<T>(deviceId: string, operation: string, run: () => Promise<T>): Promise<T> {
    if (this.activeDeviceMutations.has(deviceId)) {
      throw new Error(`Another device operation is already running for ${deviceId} (${operation})`)
    }
    this.activeDeviceMutations.add(deviceId)
    try {
      return await run()
    } finally {
      this.activeDeviceMutations.delete(deviceId)
    }
  }

  async detectCandidates(): Promise<DeviceCandidate[]> {
    const roots = await this.candidateRoots()
    const out: DeviceCandidate[] = []
    for (const rootPath of roots) {
      const [hasRockbox, hasCrateState] = await Promise.all([
        pathExists(join(rootPath, '.rockbox')),
        pathExists(join(rootPath, APP_STATE_DIR, 'device.yaml')),
      ])
      if (!hasRockbox && !hasCrateState) continue
      out.push({
        token: getPathAuthorizationService().issue(rootPath, [
          'device:connect',
          'device:pick-music-root',
        ]),
        rootPath,
        name: basename(rootPath) || rootPath,
        hasRockbox,
        hasCrateState,
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  async volumeSnapshot(): Promise<DeviceVolumeSnapshot> {
    await this.loadIgnoredUnknownRoots()
    const roots = await this.candidateRoots()
    const mountedRootsKey = [...roots].sort().join('\0')
    if (this.lastMountedRootsKey !== null && this.lastMountedRootsKey !== mountedRootsKey) {
      this.invalidateDeviceVersionsCache()
    }
    this.lastMountedRootsKey = mountedRootsKey
    const libraryRoots = getRepos()
      .folders
      .list()
      .filter(folder => folder.provider === 'local' && folder.role === 'library')
      .map(folder => resolve(folder.path))
    const candidates: DeviceCandidate[] = []
    const unknownVolumes: DeviceUnknownVolume[] = []

    for (const rootPath of roots) {
      const normalizedRoot = resolve(rootPath)
      if (this.getDeviceRowByRoot(normalizedRoot)) continue

      const hasRockbox = await pathExists(join(normalizedRoot, ROCKBOX_DIR))
      const hasCrateState = await pathExists(join(normalizedRoot, APP_STATE_DIR, 'device.yaml'))
      if (hasRockbox || hasCrateState) {
        candidates.push({
          token: getPathAuthorizationService().issue(normalizedRoot, [
            'device:connect',
            'device:pick-music-root',
          ]),
          rootPath: normalizedRoot,
          name: basename(normalizedRoot) || normalizedRoot,
          hasRockbox,
          hasCrateState,
        })
        continue
      }

      if (libraryRoots.some(libraryRoot => isInside(normalizedRoot, libraryRoot))) continue

      if (!this.ignoredUnknownRoots.has(normalizedRoot)) {
        unknownVolumes.push({
          token: getPathAuthorizationService().issue(normalizedRoot, [
            'library:add',
            'device:connect',
            'device:pick-music-root',
            'device:ignore',
          ]),
          rootPath: normalizedRoot,
          name: basename(normalizedRoot) || normalizedRoot,
        })
      }
    }

    return {
      devices: await this.listDevices(),
      candidates: candidates.sort((a, b) => a.name.localeCompare(b.name)),
      unknownVolumes: unknownVolumes.sort((a, b) => a.name.localeCompare(b.name)),
    }
  }

  async ignoreVolume(token: string): Promise<DeviceVolumeSnapshot> {
    await this.loadIgnoredUnknownRoots()
    const rootPath = getPathAuthorizationService().resolve(token, 'device:ignore', { consume: true })
    this.ignoredUnknownRoots.add(resolve(rootPath))
    await this.saveIgnoredUnknownRoots()
    return this.publishVolumeSnapshot(true)
  }

  startVolumeMonitor(intervalMs = VOLUME_MONITOR_INTERVAL_MS): void {
    if (this.volumeMonitorTimer) return
    void this.publishVolumeSnapshot(true)
    this.volumeMonitorTimer = setInterval(() => {
      void this.publishVolumeSnapshot(false)
    }, intervalMs)
    this.volumeMonitorTimer.unref?.()
  }

  stopVolumeMonitor(): void {
    if (!this.volumeMonitorTimer) return
    clearInterval(this.volumeMonitorTimer)
    this.volumeMonitorTimer = null
  }

  private async publishVolumeSnapshot(force: boolean): Promise<DeviceVolumeSnapshot> {
    const snapshot = await this.volumeSnapshot()
    const signature = JSON.stringify({
      devices: snapshot.devices.map(device => [
        device.id,
        device.rootPath,
        device.isAvailable,
        device.trackCount,
        device.lastSeenAt,
        device.lastScanAt,
        device.lastSyncAt,
      ]),
      candidates: snapshot.candidates.map(candidate => [
        candidate.rootPath,
        candidate.hasRockbox,
        candidate.hasCrateState,
      ]),
      unknownVolumes: snapshot.unknownVolumes.map(volume => volume.rootPath),
    })
    if (force || signature !== this.lastVolumeSignature) {
      this.lastVolumeSignature = signature
      broadcast('devices:volumes-changed', snapshot)
    }
    return snapshot
  }

  private ignoredVolumesPath(): string {
    return join(app.getPath('userData'), IGNORED_VOLUMES_SETTINGS_FILE)
  }

  private async loadIgnoredUnknownRoots(): Promise<void> {
    if (this.ignoredUnknownRootsLoaded) return
    this.ignoredUnknownRootsLoaded = true
    const target = this.ignoredVolumesPath()
    if (!existsSync(target)) return

    try {
      const parsed = JSON.parse(await readFile(target, 'utf8')) as PersistedIgnoredVolumes
      const roots = Array.isArray(parsed.ignoredUnknownRoots) ? parsed.ignoredUnknownRoots : []
      this.ignoredUnknownRoots = new Set(
        roots
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
          .map(value => resolve(value)),
      )
    } catch (err) {
      console.warn(`[devices] failed to read ignored volumes: ${(err as Error).message}`)
      this.ignoredUnknownRoots.clear()
    }
  }

  private async saveIgnoredUnknownRoots(): Promise<void> {
    const target = this.ignoredVolumesPath()
    const temp = `${target}.tmp-${randomUUID()}`
    await mkdir(dirname(target), { recursive: true })
    try {
      await writeFile(temp, JSON.stringify({
        version: IGNORED_VOLUMES_SETTINGS_VERSION,
        ignoredUnknownRoots: [...this.ignoredUnknownRoots].sort(),
      }, null, 2), { encoding: 'utf8', flag: 'wx' })
      await rename(temp, target)
    } finally {
      await rm(temp, { force: true }).catch(() => undefined)
    }
  }

  async pickRoot(): Promise<PickFolderResult> {
    const result = await dialog.showOpenDialog({
      title: 'Connect MP3 / DAP',
      properties: ['openDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, token: null, displayPath: null }
    }
    const displayPath = resolve(result.filePaths[0])
    const token = getPathAuthorizationService().issue(displayPath, [
      'device:connect',
      'device:pick-music-root',
    ])
    return { canceled: false, token, displayPath }
  }

  async pickMusicRoot(
    reference: DeviceRootReference,
    currentMusicRoot?: string,
  ): Promise<DeviceMusicRootPickResult> {
    const root = resolve(
      'token' in reference
        ? getPathAuthorizationService().resolve(reference.token, 'device:pick-music-root')
        : (await this.requireDevice(reference.deviceId)).root_path,
    )
    const rootStats = await stat(root)
    if (!rootStats.isDirectory()) throw new Error('Device root must be a directory')

    const current = sanitizeMusicRoot(currentMusicRoot ?? '.')
    const currentPath = this.resolveDeviceMusicRoot(root, current)
    const result = await dialog.showOpenDialog({
      title: 'Elegir carpeta de música en el MP3',
      defaultPath: existsSync(currentPath) ? currentPath : root,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, displayPath: null, musicRoot: null }
    }

    const absolutePath = resolve(result.filePaths[0])
    assertInside(root, absolutePath)
    const relativePath = toPosixRelative(root, absolutePath)
    return {
      canceled: false,
      displayPath: absolutePath,
      musicRoot: relativePath === '' ? '.' : sanitizeMusicRoot(relativePath),
    }
  }

  async listDevices(): Promise<DeviceRecord[]> {
    return Promise.all(
      this.listDeviceRows().map(async row =>
        this.rowToRecordAsync(await this.refreshDeviceRockboxState(row)),
      ),
    )
  }

  async connect(payload: DeviceConnectPayload): Promise<DeviceRecord> {
    const rootPath = getPathAuthorizationService().resolve(
      payload.token,
      'device:connect',
      { consume: true },
    )
    const rootStats = await stat(rootPath)
    if (!rootStats.isDirectory()) throw new Error('Device root must be a directory')

    const stateDir = join(rootPath, APP_STATE_DIR)
    if (payload.resetDeviceState) {
      await rm(stateDir, { recursive: true, force: true })
    }
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'database.ignore'), '', 'utf8')

    const existingDevice = await readYamlFile<DeviceYaml>(join(stateDir, 'device.yaml'))
    const existingRootRow = this.getDeviceRowByRoot(rootPath)
    const machineId = await this.machineId()
    const machinePath = join(stateDir, 'machines', `${machineId}.yaml`)
    const existingMachine = await readYamlFile<MachineYaml>(machinePath)
    const createdAt = existingDevice?.createdAt ?? existingRootRow?.created_at ?? nowIso()
    const name = (payload.name?.trim() || existingDevice?.name || basename(rootPath) || 'Rockbox Device').trim()
    const musicRoot = sanitizeMusicRoot(payload.musicRoot ?? existingDevice?.musicRoot ?? existingRootRow?.music_root ?? '.')
    const defaultMode = validateSyncMode(payload.defaultMode ?? existingDevice?.defaultSyncMode ?? existingRootRow?.sync_mode)
    const syncBase = validateSyncBase(existingRootRow?.sync_base ?? 'review')
    const requestedLibrary = payload.sourceLibraryIds
      ?.map(id => getRepos().folders.getById(id))
      .find((folder): folder is NonNullable<typeof folder> =>
        folder?.provider === 'local' && folder.role === 'library',
      )
    const pcTargetPath = payload.pcTargetPath !== undefined
      ? this.registeredLibraryPath(payload.pcTargetPath)
      : existingRootRow?.pc_target_path
        ? this.registeredLibraryPath(existingRootRow.pc_target_path)
        : requestedLibrary?.path
          ? this.registeredLibraryPath(requestedLibrary.path)
          : (() => { throw new Error(`Choose a registered library as the ${COMPUTER.short} destination`) })()
    const artworkMaxEdge = clampDeviceArtworkEdge(
      existingDevice?.artworkMaxEdge ?? existingRootRow?.artwork_max_edge ?? payload.artworkMaxEdge,
    )
    const hasRockbox = existsSync(join(rootPath, '.rockbox'))

    const linkedMachineIds = new Set(existingDevice?.linkedMachineIds ?? [])
    linkedMachineIds.add(machineId)
    const deviceId = existingDevice?.deviceId || existingRootRow?.id || randomUUID()
    const updatedAt = nowIso()
    await this.ensureDeviceMusicRoot(rootPath, musicRoot)

    const deviceYaml: DeviceYaml = {
      version: DEVICE_STATE_VERSION,
      appName: 'Crate',
      deviceId,
      name,
      musicRoot,
      defaultSyncMode: defaultMode,
      artworkMaxEdge,
      linkedMachineIds: [...linkedMachineIds],
      createdAt,
      updatedAt,
    }
    const machineYaml: MachineYaml = {
      version: DEVICE_STATE_VERSION,
      machineId,
      hostname: hostname(),
      platform: platform(),
      pcTargetPath,
      syncMode: defaultMode,
      syncBase,
      firstLinkedAt: existingMachine?.firstLinkedAt ?? updatedAt,
      lastSeenAt: updatedAt,
      lastSyncAt: existingMachine?.lastSyncAt ?? null,
    }

    await writeYamlFile(join(stateDir, 'device.yaml'), deviceYaml)
    await writeYamlFile(machinePath, machineYaml)
    this.invalidateDeviceVersionsCache(deviceId)
    this.upsertDevice({
      id: deviceId,
      name,
      root_path: rootPath,
      music_root: musicRoot,
      sync_mode: defaultMode,
      sync_base: syncBase,
      pc_target_path: pcTargetPath,
      artwork_max_edge: artworkMaxEdge,
      has_rockbox: hasRockbox ? 1 : 0,
      track_count: 0,
      created_at: createdAt,
      last_seen_at: updatedAt,
      last_scan_at: null,
      last_sync_at: null,
    })

    if (payload.sourceLibraryIds !== undefined) {
      this.setDeviceLibraries(deviceId, payload.sourceLibraryIds)
    } else if (this.deviceLibraryIds(deviceId).length === 0) {
      this.setDeviceLibraries(deviceId, getRepos().folders.list().map(folder => folder.id))
    }

    this.setPortableState(deviceId, true, null)
    const record = await this.rowToRecordAsync(this.getDeviceRow(deviceId)!)
    await this.publishVolumeSnapshot(true)
    return record
  }

  async updateSettings(deviceId: string, settings: DeviceSettingsUpdate): Promise<DeviceRecord> {
    const row = await this.requireDevice(deviceId)
    const artworkMaxEdge = clampDeviceArtworkEdge(settings.artworkMaxEdge, row.artwork_max_edge)
    const defaultMode = settings.defaultMode === undefined
      ? row.sync_mode
      : validateSyncMode(settings.defaultMode)
    const syncBase = settings.syncBase === undefined
      ? validateSyncBase(row.sync_base)
      : validateSyncBase(settings.syncBase)
    const musicRoot = settings.musicRoot === undefined
      ? row.music_root
      : sanitizeMusicRoot(settings.musicRoot)
    const pcTargetPath = settings.pcTargetPath === undefined
      ? this.registeredLibraryPath(row.pc_target_path)
      : this.registeredLibraryPath(settings.pcTargetPath.trim() || row.pc_target_path)
    await this.ensureDeviceMusicRoot(row.root_path, musicRoot)
    const updatedAt = nowIso()
    const stateDir = join(row.root_path, APP_STATE_DIR)
    const devicePath = join(stateDir, 'device.yaml')
    const existingDevice = await readYamlFile<DeviceYaml>(devicePath)
    const machineId = await this.machineId()
    const linkedMachineIds = new Set(existingDevice?.linkedMachineIds ?? [])
    linkedMachineIds.add(machineId)

    const deviceYaml: DeviceYaml = {
      version: existingDevice?.version ?? DEVICE_STATE_VERSION,
      appName: existingDevice?.appName ?? 'Crate',
      deviceId: row.id,
      name: row.name,
      musicRoot,
      defaultSyncMode: defaultMode,
      artworkMaxEdge,
      linkedMachineIds: [...linkedMachineIds],
      createdAt: existingDevice?.createdAt ?? row.created_at,
      updatedAt,
    }

    const machinePath = join(stateDir, 'machines', `${machineId}.yaml`)
    const existingMachine = await readYamlFile<MachineYaml>(machinePath)
    const machineYaml: MachineYaml = {
      version: existingMachine?.version ?? DEVICE_STATE_VERSION,
      machineId,
      hostname: existingMachine?.hostname ?? hostname(),
      platform: existingMachine?.platform ?? platform(),
      pcTargetPath,
      syncMode: defaultMode,
      syncBase,
      firstLinkedAt: existingMachine?.firstLinkedAt ?? updatedAt,
      lastSeenAt: updatedAt,
      lastSyncAt: existingMachine?.lastSyncAt ?? row.last_sync_at,
    }
    getDatabase()
      .prepare(`UPDATE devices SET music_root = ?, sync_mode = ?, sync_base = ?, pc_target_path = ?, artwork_max_edge = ?, last_seen_at = ? WHERE id = ?`)
      .run(musicRoot, defaultMode, syncBase, pcTargetPath, artworkMaxEdge, updatedAt, row.id)
    if (settings.sourceLibraryIds !== undefined) {
      this.setDeviceLibraries(row.id, settings.sourceLibraryIds)
    }

    try {
      await writeYamlFile(devicePath, deviceYaml)
      await writeYamlFile(machinePath, machineYaml)
      this.invalidateDeviceVersionsCache(row.id)
      this.setPortableState(row.id, true, null)
    } catch (err) {
      if (!isPortableWriteError(err)) throw err
      this.setPortableState(
        row.id,
        false,
        `La configuración local se guardó, pero no se pudo actualizar .crate en el dispositivo: ${errorMessage(err)}`,
      )
    }

    const record = await this.rowToRecordAsync(this.getDeviceRow(row.id)!)
    await this.publishVolumeSnapshot(true)
    return record
  }

  async scan(deviceId: string): Promise<DeviceScanResult> {
    const row = await this.requireDevice(deviceId)
    const scan = await this.scanDeviceRow(row, true)
    const storage = await this.deviceStorage(row, scan.tracks)
    const scannedAt = nowIso()
    // No pisar un conteo válido con 0 cuando el walk encontró archivos pero
    // ninguno se pudo leer (scan fallido); sí persistir 0 si el device está
    // realmente vacío (no se detectaron archivos).
    const scanLikelyFailed = scan.tracks.length === 0 && scan.summary.scanned > 0
    const nextTrackCount = scanLikelyFailed ? row.track_count : scan.tracks.length
    getDatabase()
      .prepare(`UPDATE devices SET track_count = ?, last_scan_at = ?, last_seen_at = ? WHERE id = ?`)
      .run(nextTrackCount, scannedAt, scannedAt, row.id)
    this.invalidateDeviceVersionsCache(row.id)
    const device = await this.rowToRecordAsync(this.getDeviceRow(row.id)!)
    await this.publishVolumeSnapshot(true)
    return {
      device,
      tracks: scan.tracks,
      summary: scan.summary,
      storage,
    }
  }

  async resolvePlaybackTrack(deviceId: string, trackKey: string): Promise<{ path: string; duration: number }> {
    const row = await this.requireDevice(deviceId)
    await this.assertDeviceIdentity(row)
    const normalizedKey = keyForRelativePath(trackKey)
    if (!normalizedKey) throw new Error('Device playback track key is required')
    const scan = await this.scanDeviceRow(row, false)
    const matches = scan.tracks.filter(track => track.key === normalizedKey)
    if (matches.length !== 1) throw new Error('Device playback track is missing or ambiguous')
    const track = matches[0]
    await assertNoSymlinkTraversal(this.deviceMusicRoot(row), track.absolutePath)
    return { path: track.absolutePath, duration: track.duration }
  }

  // Read-only artwork analysis for the device "Optimizar" section. Scans every
  // audio file already on the device, probes the embedded artwork dimensions and
  // reports which tracks exceed the device's max edge. Never modifies files.
  async analyzeDeviceArtwork(deviceId: string): Promise<DeviceArtworkAnalysisResult> {
    const row = await this.requireDevice(deviceId)
    const maxEdge = clampDeviceArtworkEdge(row.artwork_max_edge)
    const musicRoot = this.deviceMusicRoot(row)
    const files = await this.collectAudioFiles(row.id, musicRoot, false)

    const summary: DeviceArtworkAnalysisSummary = {
      scanned: 0,
      oversized: 0,
      withinLimit: 0,
      noArtwork: 0,
      unsupported: 0,
      errors: 0,
    }
    const items: DeviceArtworkAnalysisItem[] = []

    this.throttledBroadcast('devices:artwork-analyze:progress', true, {
      deviceId: row.id,
      scanned: 0,
      total: files.length,
      phase: 'scanning',
    })

    let processed = 0
    for (const file of files) {
      const relativePath = toPosixRelative(musicRoot, file)
      try {
        const probe = probeEmbeddedArtwork(file)
        const evaluated = this.evaluateArtworkProbe(probe, maxEdge)
        summary.scanned += 1
        switch (evaluated.status) {
          case 'oversized':
            summary.oversized += 1
            break
          case 'within_limit':
            summary.withinLimit += 1
            break
          case 'no_artwork':
            summary.noArtwork += 1
            break
          case 'unsupported':
            summary.unsupported += 1
            break
        }
        if (evaluated.status === 'oversized') {
          items.push({
            key: keyForRelativePath(relativePath),
            relativePath,
            title: probe.title || basename(file),
            artist: probe.artist,
            album: probe.album,
            format: evaluated.format,
            width: evaluated.width,
            height: evaluated.height,
            status: 'oversized',
          })
        }
      } catch (err) {
        summary.errors += 1
        console.warn(`[devices] artwork analyze skip ${file}:`, (err as Error).message)
      } finally {
        processed += 1
        this.throttledBroadcast('devices:artwork-analyze:progress', false, {
          deviceId: row.id,
          scanned: processed,
          total: files.length,
          phase: 'reading',
        })
        if (shouldYieldArtworkAnalysis(processed, files.length)) {
          await yieldToEventLoop()
        }
      }
    }

    this.throttledBroadcast('devices:artwork-analyze:progress', true, {
      deviceId: row.id,
      scanned: processed,
      total: files.length,
      phase: 'complete',
    })

    // Biggest offenders first, then stable by path.
    items.sort((a, b) => {
      const aEdge = Math.max(a.width ?? 0, a.height ?? 0)
      const bEdge = Math.max(b.width ?? 0, b.height ?? 0)
      if (aEdge !== bEdge) return bEdge - aEdge
      return a.relativePath.localeCompare(b.relativePath)
    })

    return {
      deviceId: row.id,
      artworkMaxEdge: maxEdge,
      analyzedAt: nowIso(),
      summary,
      items,
    }
  }

  async optimizeDeviceArtwork(
    deviceId: string,
    selection?: DeviceArtworkOptimizationSelection,
  ): Promise<DeviceArtworkOptimizationSummary> {
    return this.withDeviceMutation(deviceId, 'optimize artwork', async () => {
      const row = await this.requireDevice(deviceId)
      await this.assertDeviceIdentity(row)
      await this.assertPortableStateWritable(row)
      const deviceMusicRoot = this.deviceMusicRoot(row)
      const selectedDeviceFiles = selection
        ? resolveArtworkOptimizationFiles(deviceMusicRoot, selection)
        : undefined
      const startedAt = nowIso()
      const plan: DeviceSyncPlan = {
        id: randomUUID(),
        deviceId: row.id,
        deviceName: row.name,
        mode: row.sync_mode,
        createdAt: startedAt,
        pcTargetPath: row.pc_target_path,
        actions: [],
        summary: summaryFor([], row.track_count, row.track_count),
        deviceIndexWarning: null,
      }
      const journal = this.createSyncJournal(
        randomUUID(),
        plan,
        row.root_path,
        deviceMusicRoot,
        startedAt,
        false,
      )
      const journalPath = this.journalPath(row.id, journal.id)
      await this.writeCompactedJournal(journalPath, journal)

      try {
        await this.optimizeArtworkForJournal(
          plan,
          deviceMusicRoot,
          row.artwork_max_edge,
          journalPath,
          journal,
          selectedDeviceFiles,
        )
        const summary = this.artworkSummaryFromJournal(journal)
        const completedAt = nowIso()
        journal.status = 'completed'
        journal.phase = 'complete'
        journal.completedAt = completedAt
        journal.updatedAt = completedAt
        await this.writeCompactedJournal(journalPath, journal).catch(() => undefined)
        await unlink(journalPath).catch(() => undefined)
        await removeSyncJournalEvents(journalPath)
        getDatabase()
          .prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`)
          .run(completedAt, row.id)
        await this.publishVolumeSnapshot(true)
        this.broadcastSyncProgress(plan, 'complete', journal.artwork.length, journal.artwork.length)
        return summary
      } catch (err) {
        const completedAt = nowIso()
        journal.status = 'failed'
        journal.phase = 'complete'
        journal.completedAt = completedAt
        journal.updatedAt = completedAt
        await this.writeCompactedJournal(journalPath, journal).catch(() => undefined)
        throw err
      }
    })
  }

  // Collapses a file's embedded pictures into a single track-level verdict: the
  // most severe status wins (oversized > within_limit > unsupported), and among
  // ties the largest picture is reported so the UI shows the worst dimensions.
  private evaluateArtworkProbe(
    probe: EmbeddedArtworkProbe,
    maxEdge: number,
  ): { status: ArtworkStatus; format: 'jpeg' | 'png' | null; width: number | null; height: number | null } {
    if (probe.pictures.length === 0) {
      return { status: 'no_artwork', format: null, width: null, height: null }
    }
    const rank: Record<ArtworkStatus, number> = {
      no_artwork: 0,
      unsupported: 1,
      within_limit: 2,
      oversized: 3,
    }
    let chosen: EmbeddedArtworkProbePicture = probe.pictures[0]
    let chosenStatus: ArtworkStatus = 'unsupported'
    let chosenEdge = -1
    let first = true
    for (const picture of probe.pictures) {
      const status = classifyArtwork({
        maxEdge,
        hasPicture: true,
        format: picture.format,
        width: picture.width,
        height: picture.height,
      })
      const edge = Math.max(picture.width ?? 0, picture.height ?? 0)
      const better =
        first ||
        rank[status] > rank[chosenStatus] ||
        (rank[status] === rank[chosenStatus] && edge > chosenEdge)
      if (better) {
        chosen = picture
        chosenStatus = status
        chosenEdge = edge
        first = false
      }
    }
    return { status: chosenStatus, format: chosen.format, width: chosen.width, height: chosen.height }
  }

  async overview(deviceId: string): Promise<DeviceOverviewResult> {
    const stored = this.getDeviceRow(deviceId)
    if (!stored) throw new Error('Device is not connected')
    // Wake the drive off the event loop first; the spin-up wait happens on the
    // libuv threadpool so the UI (and audio) stay responsive while it spins up.
    await stat(stored.root_path).catch(() => undefined)
    const row = (await pathExists(stored.root_path))
      ? await this.refreshDeviceRockboxState(stored)
      : stored
    return {
      device: await this.rowToRecordAsync(row),
      capacity: await this.deviceCapacity(row),
    }
  }

  async deviceLibrary(deviceId: string, options: DeviceLibraryOptions = {}): Promise<DeviceLibraryResult> {
    const row = await this.requireDevice(deviceId)
    const scan = await this.scanDeviceRow(row, options.progress === true)
    const [playlists, rockboxThemeResult, storage] = await Promise.all([
      this.scanDevicePlaylists(row, scan.tracks),
      scanRockboxThemes(row.root_path),
      this.deviceStorage(row, scan.tracks),
    ])
    const rockboxThemes = rockboxThemeResult.themes
    const scannedAt = nowIso()
    // Don't clobber a valid count with 0 when the scan likely failed (files were
    // found but none could be read); only persist 0 for a genuinely empty device.
    const libScanLikelyFailed = scan.tracks.length === 0 && scan.summary.scanned > 0
    const nextLibTrackCount = libScanLikelyFailed ? row.track_count : scan.tracks.length
    getDatabase()
      .prepare(`UPDATE devices SET track_count = ?, last_seen_at = ? WHERE id = ?`)
      .run(nextLibTrackCount, scannedAt, row.id)
    const device = await this.rowToRecordAsync(this.getDeviceRow(row.id)!)
    await this.publishVolumeSnapshot(true)

    const albums = this.deviceAlbums(scan.tracks)
    const artists = this.deviceArtists(scan.tracks)
    return {
      device,
      tracks: scan.tracks,
      albums,
      artists,
      playlists,
      rockboxThemes,
      rockboxThemeScan: rockboxThemeResult.scan,
      storage,
      scanSummary: scan.summary,
      summary: {
        trackCount: scan.tracks.length,
        albumCount: albums.length,
        artistCount: artists.length,
        playlistCount: playlists.length,
        rockboxThemeCount: rockboxThemes.length,
      },
    }
  }

  async rockboxThemes(deviceId: string): Promise<RockboxThemeLibraryResult> {
    const row = await this.requireDevice(deviceId)
    const rockboxThemeResult = await scanRockboxThemes(row.root_path)
    const scannedAt = nowIso()
    getDatabase()
      .prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`)
      .run(scannedAt, row.id)
    const device = await this.rowToRecordAsync(this.getDeviceRow(row.id)!)
    await this.publishVolumeSnapshot(true)

    return {
      device,
      themes: rockboxThemeResult.themes,
      scan: rockboxThemeResult.scan,
    }
  }

  async rockboxThemeAssetPath(deviceId: string, relativePath: string): Promise<string> {
    const row = await this.requireDevice(deviceId)
    const normalized = relativePath.split('\\').join('/').replace(/^\/+/, '')
    if (!normalized || isRockboxIgnoredRelativePath(normalized)) {
      throw new Error('Invalid Rockbox theme asset path')
    }
    const parts = normalized.split('/').filter(Boolean)
    if (parts.some(part => part === '.' || part === '..' || part.includes('\u0000'))) {
      throw new Error('Invalid Rockbox theme asset path')
    }
    const rockboxRoot = join(row.root_path, ROCKBOX_DIR)
    const target = fromPosix(rockboxRoot, parts.join('/'))
    await assertNoSymlinkTraversal(rockboxRoot, target)
    if (!(await pathExists(target))) throw new Error('Rockbox theme asset was not found')
    return target
  }

  async deleteRockboxTheme(deviceId: string, themeId: string): Promise<RockboxThemeDeleteResult> {
    const row = await this.requireDevice(deviceId)
    const rockboxRoot = join(row.root_path, ROCKBOX_DIR)
    const before = await scanRockboxThemes(row.root_path)
    const theme = before.themes.find(item => item.id === themeId)
    if (!theme) throw new Error('Rockbox theme was not found')

    const referencedByOtherThemes = new Set(
      before.themes
        .filter(item => item.id !== themeId)
        .flatMap(item => [item.configPath, item.wpsPath ?? '', item.sbsPath ?? '', item.fmsPath ?? ''])
        .filter(Boolean),
    )
    const candidatePaths = new Set<string>([
      theme.configPath,
      theme.wpsPath ?? '',
      theme.sbsPath ?? '',
      theme.fmsPath ?? '',
    ].filter(path => Boolean(path) && !referencedByOtherThemes.has(path)))
    const themeAssetDir = `wps/${sanitizeThemeName(theme.name)}`
    if (await pathExists(fromPosix(rockboxRoot, themeAssetDir))) candidatePaths.add(themeAssetDir)

    const files: RockboxThemeDeleteFileResult[] = []
    for (const relativePath of [...candidatePaths]) {
      files.push(await this.deleteRockboxThemePath(rockboxRoot, relativePath))
    }
    this.invalidateDeviceVersionsCache(row.id)

    const after = await scanRockboxThemes(row.root_path)
    return {
      themeId,
      deleted: files.filter(file => file.status === 'deleted').length,
      missing: files.filter(file => file.status === 'missing').length,
      failed: files.filter(file => file.status === 'failed').length,
      files,
      themes: after.themes,
      scan: after.scan,
    }
  }

  async installRockboxThemes(deviceId: string, sourcePaths: string[]): Promise<RockboxThemeInstallResult> {
    const row = await this.requireDevice(deviceId)
    const rockboxRoot = join(row.root_path, ROCKBOX_DIR)
    if (!(await pathExists(rockboxRoot))) {
      throw new Error('Rockbox is not installed on this device')
    }

    const sources: RockboxThemeInstallSourceResult[] = []
    for (const rawPath of [...new Set(sourcePaths.map(path => resolve(path)))]) {
      sources.push(await this.installRockboxThemeSource(rockboxRoot, rawPath))
    }
    this.invalidateDeviceVersionsCache(row.id)

    return {
      installed: sources.filter(source => source.status === 'installed').length,
      skipped: sources.filter(source => source.status === 'skipped').length,
      failed: sources.filter(source => source.status === 'failed').length,
      sources,
      ...(await scanRockboxThemes(row.root_path)),
    }
  }

  async planSync(request: DeviceSyncPlanRequest): Promise<DeviceSyncPlan> {
    const row = await this.requireDevice(request.deviceId)
    const mode = validateSyncMode(request.mode)
    const pcTargetPath = request.pcTargetPath === undefined
      ? this.registeredLibraryPath(row.pc_target_path)
      : this.registeredLibraryPath(request.pcTargetPath)
    const deviceMusicRoot = this.deviceMusicRoot(row)
    const libraryIds = this.deviceLibraryIds(row.id)
    const fullSync = request.fullSync === true
    const baseline = await this.readLibraryState(row)
    const lastSyncAtMs = isFiniteTime(row.last_sync_at)
    const useIncremental = !fullSync && Number.isFinite(lastSyncAtMs) && isUsableLibraryState(baseline)
    const reusableMetadata = useIncremental ? buildReusableDeviceTrackMetadata(baseline) : undefined
    const [pcTracks, deviceScan] = await Promise.all([
      this.pcLibraryTracks(libraryIds.length > 0 ? new Set(libraryIds) : undefined),
      this.scanDeviceRow(row, false, {
        changedSinceMs: useIncremental ? lastSyncAtMs : undefined,
        reusableMetadataByKey: reusableMetadata,
      }),
    ])
    this.assertUniqueTrackKeys(pcTracks, COMPUTER.library)
    this.assertUniqueTrackKeys(deviceScan.tracks, 'device')

    const changedPcTracks = useIncremental
      ? tracksChangedSince(pcTracks, lastSyncAtMs)
      : new Set<string>()
    const changedDeviceTracks = useIncremental
      ? tracksChangedSince(deviceScan.tracks, lastSyncAtMs)
      : new Set<string>()

    // Guard contra el plan catastrófico "copiar toda la librería": si el índice
    // del device quedó vacío pero el dispositivo debería tener contenido (se
    // detectaron archivos que no se pudieron leer, o antes había temas/baseline),
    // no construimos las acciones y avisamos para reescanear.
    const deviceFilesFound = deviceScan.summary.scanned
    const baselineDeviceCount = baseline ? Object.keys(baseline.device.tracks ?? {}).length : 0
    const hadContentBefore = (row.track_count ?? 0) > 0 || baselineDeviceCount > 0
    const deviceIndexSuspect =
      deviceScan.tracks.length === 0 && (deviceFilesFound > 0 || hadContentBefore)

    const pendingAlbumMoves = this.pendingTrackAlbumMoves(row.id)
    let actions = deviceIndexSuspect
      ? []
      : this.buildActions({
          mode,
          pcTracks,
          deviceTracks: deviceScan.tracks,
          baseline,
          fullSync: !useIncremental,
          changedPcTrackKeys: changedPcTracks,
          changedDeviceTrackKeys: changedDeviceTracks,
          deviceMusicRoot,
          pcTargetPath,
        })
    if (!deviceIndexSuspect && pendingAlbumMoves.length > 0 && mode !== 'device_to_pc') {
      actions = applyPendingTrackAlbumMovesToPlan({
        actions,
        mode,
        pcTracks,
        deviceTracks: deviceScan.tracks,
        moves: pendingAlbumMoves,
        makeAction: (kind, key, pc, device, reason) =>
          this.makeAction(kind, key, pc, device, reason, deviceMusicRoot, pcTargetPath),
      })
    }
    if (!deviceIndexSuspect) {
      actions = await this.applyDuplicateDeletionIntents(
        row.id,
        actions,
        deviceScan.tracks,
        deviceMusicRoot,
        pcTargetPath,
      )
    }
    const moveWarning = pendingAlbumMoves.length > 0 && mode === 'device_to_pc'
      ? 'Hay temas movidos localmente a otro álbum; device_to_pc no fuerza esos movimientos en el MP3.'
      : null
    const deviceIndexWarning = deviceIndexSuspect
      ? deviceFilesFound > 0
        ? `Se detectaron ${deviceFilesFound} archivos en el dispositivo pero no se pudo leer su metadata. Reescaneá antes de sincronizar.`
        : 'El índice del dispositivo quedó vacío aunque debería tener temas. Reescaneá antes de sincronizar.'
      : null
    const combinedWarning = [deviceIndexWarning, moveWarning].filter(Boolean).join(' ')
    const plan: DeviceSyncPlan = {
      id: randomUUID(),
      deviceId: row.id,
      deviceName: row.name,
      mode,
      createdAt: nowIso(),
      pcTargetPath,
      actions,
      summary: summaryFor(actions, pcTracks.length, deviceScan.tracks.length),
      deviceIndexWarning: combinedWarning || null,
    }

    this.purgeExpiredPlans()
    this.planCache.set(plan.id, {
      plan,
      deviceRoot: row.root_path,
      deviceMusicRoot,
      deviceFiles: deviceScan.tracks.map(track => track.absolutePath),
      expiresAt: Date.now() + PLAN_CACHE_TTL_MS,
    })
    while (this.planCache.size > PLAN_CACHE_MAX_ENTRIES) {
      const oldestKey = this.planCache.keys().next().value
      if (oldestKey === undefined) break
      this.planCache.delete(oldestKey)
    }
    return plan
  }

  async localAccessRequirementsForPlan(request: DeviceSyncPlanRequest): Promise<Array<{ rootPath: string; mode: 'read' | 'write' }>> {
    const row = await this.requireDevice(request.deviceId)
    const libraryIds = this.deviceLibraryIds(row.id)
    const allowedIds = libraryIds.length > 0 ? new Set(libraryIds) : null
    return getRepos().folders.list()
      .filter(folder => (
        folder.provider === 'local'
        && folder.role === 'library'
        && (allowedIds == null || allowedIds.has(folder.id))
      ))
      .map(folder => ({ rootPath: resolve(folder.path), mode: 'read' as const }))
  }

  localAccessRequirementsForApply(
    planId: string,
    selection?: DeviceSyncApplySelection,
  ): Array<{ rootPath: string; mode: 'read' | 'write' }> {
    this.purgeExpiredPlans()
    const cached = this.planCache.get(planId)
    if (!cached) throw new Error('Sync plan expired. Create a new plan before applying.')
    const executable = this.planForSelection(cached.plan, selection, cached.deviceMusicRoot)
    return this.localAccessRequirementsForExecutablePlan(executable)
  }

  async localAccessRequirementsForJournal(journalId: string): Promise<Array<{ rootPath: string; mode: 'read' | 'write' }>> {
    const found = await this.findPendingJournal(journalId)
    if (!found) throw new Error('Pending sync journal was not found')
    return this.localAccessRequirementsForExecutablePlan(found.journal.plan)
  }

  private localAccessRequirementsForExecutablePlan(
    plan: DeviceSyncPlan,
  ): Array<{ rootPath: string; mode: 'read' | 'write' }> {
    const modes = new Map<string, 'read' | 'write'>()
    const add = (path: string | null, mode: 'read' | 'write') => {
      if (!path) return
      const rootPath = this.pcAllowedRoot(path, plan.pcTargetPath)
      if (mode === 'write' || !modes.has(rootPath)) modes.set(rootPath, mode)
    }
    for (const action of plan.actions) {
      if (action.kind === 'copy_pc_to_device' || action.kind === 'replace_device') {
        add(action.sourcePath, 'read')
      } else if (action.kind === 'copy_device_to_pc' || action.kind === 'replace_pc') {
        add(action.destinationPath, 'write')
      } else if (action.kind === 'delete_pc') {
        add(action.sourcePath, 'write')
      }
    }
    return [...modes].map(([rootPath, mode]) => ({ rootPath, mode }))
  }

  private purgeExpiredPlans(): void {
    const now = Date.now()
    for (const [id, entry] of this.planCache) {
      if (entry.expiresAt <= now) this.planCache.delete(id)
    }
  }

  private planForSelection(
    plan: DeviceSyncPlan,
    selection: DeviceSyncApplySelection | undefined,
    deviceMusicRoot: string,
  ): DeviceSyncPlan {
    if (!selection) return plan

    const selectedIds = new Set(selection.actionIds ?? [])
    const hasExplicitSelection = Array.isArray(selection.actionIds)
    const resolutions = new Map(
      (selection.conflictResolutions ?? []).map(item => [item.actionId, item.kind]),
    )
    const actions: DeviceSyncAction[] = []

    for (const action of plan.actions) {
      const resolution = resolutions.get(action.id)
      if (resolution && resolution !== 'skip_conflict') {
        if (hasExplicitSelection && !selectedIds.has(action.id)) continue
        actions.push(this.resolvePlanAction(action, resolution, deviceMusicRoot, plan.pcTargetPath))
        continue
      }

      if (action.kind === 'skip_conflict') continue
      if (!hasExplicitSelection || selectedIds.has(action.id)) actions.push(action)
    }

    return {
      ...plan,
      actions,
      summary: summaryFor(actions, plan.summary.pcBefore, plan.summary.deviceBefore),
    }
  }

  private selectionCoversPlan(plan: DeviceSyncPlan, selection: DeviceSyncApplySelection | undefined): boolean {
    const selectedIds = new Set(selection?.actionIds ?? [])
    const hasExplicitSelection = Array.isArray(selection?.actionIds)
    const resolutions = new Map(
      (selection?.conflictResolutions ?? []).map(item => [item.actionId, item.kind]),
    )

    for (const action of plan.actions) {
      if (action.kind === 'skip_conflict') {
        const resolution = resolutions.get(action.id)
        if (!resolution || resolution === 'skip_conflict') return false
      } else if (hasExplicitSelection && !selectedIds.has(action.id)) {
        return false
      }
    }

    return true
  }

  async applySync(planId: string, selection?: DeviceSyncApplySelection): Promise<DeviceSyncApplyResult> {
    this.purgeExpiredPlans()
    const cached = this.planCache.get(planId)
    if (!cached) throw new Error('Sync plan expired. Create a new plan before applying.')

    const { plan } = cached
    return this.withDeviceMutation(plan.deviceId, 'sync', async () => {
      const row = await this.requireDevice(plan.deviceId)
      const validatedPlan: DeviceSyncPlan = {
        ...plan,
        pcTargetPath: this.registeredLibraryPath(plan.pcTargetPath),
      }
      await this.assertDeviceIdentity(row)
      await this.assertPortableStateWritable(row)
      const deviceMusicRoot = this.deviceMusicRoot(row)
      if (resolve(cached.deviceRoot) !== resolve(row.root_path)) {
        throw new Error('Device mount path changed after planning. Create a new sync plan.')
      }
      await this.purgeExpiredTrash(row)
      const executablePlan = this.planForSelection(validatedPlan, selection, deviceMusicRoot)
      await this.assertPlanCapacity(row, executablePlan)
      const writeCompleteState = this.selectionCoversPlan(plan, selection)
      const runId = randomUUID()
      const startedAt = nowIso()
      const journal = this.createSyncJournal(
        runId,
        executablePlan,
        row.root_path,
        deviceMusicRoot,
        startedAt,
        writeCompleteState,
      )
      const journalPath = this.journalPath(plan.deviceId, journal.id)
      await this.writeCompactedJournal(journalPath, journal)
      this.upsertSyncRun(runId, executablePlan, startedAt)

      const result = await this.executeJournal(
        row,
        executablePlan,
        row.root_path,
        deviceMusicRoot,
        journalPath,
        journal,
        cached.deviceFiles,
      )
      if (result.failed.length === 0) this.planCache.delete(plan.id)
      return result
    })
  }

  async listPendingJournals(): Promise<DevicePendingJournal[]> {
    const journals = await this.loadPendingJournals()
    return journals
      .map(entry => this.toPendingJournal(entry.journal, entry.trusted))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async resumeJournal(journalId: string): Promise<DeviceSyncApplyResult> {
    const found = await this.findPendingJournal(journalId)
    if (!found) throw new Error('Pending sync journal was not found')
    if (!found.trusted) {
      throw new Error('This legacy device journal is untrusted. Discard it and create a new sync plan.')
    }

    const deviceId = found.journal.plan.deviceId
    return this.withDeviceMutation(deviceId, 'resume', async () => {
      const row = await this.requireDevice(deviceId)
      await this.assertDeviceIdentity(row)
      const deviceMusicRoot = this.deviceMusicRoot(row)
      await this.purgeExpiredTrash(row)
      const journal = await this.rebuildJournalForResume(found.journal, row)
      await this.assertPlanCapacity(row, journal.plan)
      journal.status = 'running'
      journal.phase = null
      journal.deviceRoot = row.root_path
      journal.deviceMusicRoot = deviceMusicRoot
      journal.updatedAt = nowIso()
      await this.writeCompactedJournal(found.path, journal)
      this.upsertSyncRun(journal.runId, journal.plan, journal.startedAt)

      return this.executeJournal(
        row,
        journal.plan,
        row.root_path,
        deviceMusicRoot,
        found.path,
        journal,
        undefined,
      )
    })
  }

  async discardJournal(journalId: string): Promise<void> {
    const found = await this.findPendingJournal(journalId)
    if (!found) return
    found.journal.status = 'discarded'
    found.journal.phase = null
    found.journal.updatedAt = nowIso()
    found.journal.completedAt = found.journal.updatedAt
    await this.writeCompactedJournal(found.path, found.journal)
  }

  private async candidateRoots(): Promise<string[]> {
    const roots: string[] = []
    const pushChildren = async (root: string) => {
      try {
        const entries = await readdir(root, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          roots.push(join(root, entry.name))
        }
      } catch {
        /* ignore missing or unreadable mount root */
      }
    }

    if (process.platform === 'darwin') {
      await pushChildren('/Volumes')
    } else if (process.platform === 'win32') {
      const drives = Array.from(
        { length: 90 - 68 + 1 },
        (_, index) => `${String.fromCharCode(68 + index)}:\\`,
      )
      const accessible = await Promise.all(
        drives.map(async drive => ((await pathExists(drive)) ? drive : null)),
      )
      for (const drive of accessible) {
        if (drive) roots.push(drive)
      }
    } else {
      const user = userInfo().username
      await pushChildren(`/run/media/${user}`)
      await pushChildren(`/media/${user}`)
      await pushChildren('/mnt')
    }
    return [...new Set(roots.map(root => resolve(root)))]
  }

  private hostJournalDir(deviceId: string): string {
    return join(app.getPath('userData'), 'device-sync-journals', deviceId)
  }

  private journalPath(deviceId: string, journalId: string): string {
    return join(this.hostJournalDir(deviceId), `sync-${journalId}.yaml`)
  }

  private async writeCompactedJournal(journalPath: string, journal: SyncJournalYaml): Promise<void> {
    journal.eventsEpoch = randomUUID().slice(0, 12)
    await writeYamlFile(journalPath, journal)
    await removeSyncJournalEvents(journalPath)
  }

  private createSyncJournal(
    runId: string,
    plan: DeviceSyncPlan,
    deviceRoot: string,
    deviceMusicRoot: string,
    startedAt: string,
    writeCompleteState: boolean,
  ): SyncJournalYaml {
    return {
      version: DEVICE_STATE_VERSION,
      kind: 'device-sync',
      id: runId,
      runId,
      status: 'running',
      phase: null,
      plan,
      writeCompleteState,
      deviceRoot,
      deviceMusicRoot,
      startedAt,
      updatedAt: startedAt,
      actions: plan.actions
        .filter(action => action.kind !== 'skip_conflict')
        .map(action => ({
          id: action.id,
          kind: action.kind,
          relativePath: action.relativePath,
          sourcePath: action.sourcePath,
          destinationPath: action.destinationPath,
          status: 'pending',
        })),
      artwork: [],
    }
  }

  private isPendingJournal(journal: SyncJournalYaml | null): journal is SyncJournalYaml {
    return Boolean(
      journal &&
      journal.version === DEVICE_STATE_VERSION &&
      journal.kind === 'device-sync' &&
      typeof journal.id === 'string' &&
      typeof journal.runId === 'string' &&
      journal.plan &&
      typeof journal.plan.deviceId === 'string' &&
      Array.isArray(journal.plan.actions) &&
      Array.isArray(journal.actions) &&
      journal.actions.length <= MAX_JOURNAL_STEPS &&
      (journal.artwork === undefined || (Array.isArray(journal.artwork) && journal.artwork.length <= MAX_JOURNAL_STEPS)) &&
      (journal.status === 'running' || journal.status === 'failed')
    )
  }

  private async readJournalDirectory(dir: string, trusted: boolean): Promise<PendingJournalEntry[]> {
    const out: PendingJournalEntry[] = []
    if (!existsSync(dir)) return out
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return out
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith('sync-') || !entry.name.endsWith('.yaml')) continue
      const path = join(dir, entry.name)
      const journal = await readYamlFile<SyncJournalYaml>(path)
      if (!this.isPendingJournal(journal)) continue
      journal.artwork ??= []
      if (trusted) {
        try {
          await replaySyncJournalEventsFile(path, journal, {
            maxSteps: MAX_JOURNAL_STEPS,
            onMalformedLine: (lineNumber, err) => {
              console.warn(`[devices] skipping malformed journal event line ${lineNumber} in ${path}:`, errorMessage(err))
            },
          })
        } catch (err) {
          console.warn(`[devices] failed to replay journal events for ${path}:`, errorMessage(err))
        }
      }
      if (trusted && sanitizeLegacyDeviceSyncJournal(journal)) {
        await this.writeCompactedJournal(path, journal).catch(() => undefined)
      }
      if (!this.isPendingJournal(journal)) continue
      out.push({ path, journal, trusted })
    }
    return out
  }

  private async loadPendingJournals(): Promise<PendingJournalEntry[]> {
    const out: PendingJournalEntry[] = []
    for (const row of this.listDeviceRows()) {
      out.push(...await this.readJournalDirectory(this.hostJournalDir(row.id), true))
      if (existsSync(row.root_path)) {
        const legacy = await this.readJournalDirectory(join(row.root_path, APP_STATE_DIR, JOURNAL_DIR), false)
        for (const item of legacy) {
          if (!out.some(existing => existing.journal.id === item.journal.id)) out.push(item)
        }
      }
    }
    return out
  }

  private async findPendingJournal(journalId: string): Promise<PendingJournalEntry | null> {
    const pending = await this.loadPendingJournals()
    return pending.find(entry => entry.journal.id === journalId || entry.journal.runId === journalId) ?? null
  }

  private async rebuildJournalForResume(journal: SyncJournalYaml, row: DeviceRow): Promise<SyncJournalYaml> {
    const pendingKeys = new Set(
      journal.actions
        .filter(step => step.status !== 'completed')
        .map(step => `${step.kind}:${keyForRelativePath(step.relativePath)}`),
    )
    const fresh = await this.planSync({
      deviceId: row.id,
      mode: journal.plan.mode,
      pcTargetPath: journal.plan.pcTargetPath,
      fullSync: true,
    })
    if (fresh.deviceIndexWarning) throw new Error(fresh.deviceIndexWarning)

    const freshByRelative = new Map<string, DeviceSyncAction[]>()
    for (const action of fresh.actions) {
      const key = keyForRelativePath(action.relativePath)
      const list = freshByRelative.get(key) ?? []
      list.push(action)
      freshByRelative.set(key, list)
    }

    const actions = fresh.actions.filter(action => pendingKeys.has(`${action.kind}:${keyForRelativePath(action.relativePath)}`))
    for (const key of pendingKeys) {
      if (actions.some(action => `${action.kind}:${keyForRelativePath(action.relativePath)}` === key)) continue
      const relativeKey = key.slice(key.indexOf(':') + 1)
      const changed = freshByRelative.get(relativeKey)
      if (changed?.some(action => action.kind === 'skip_conflict')) {
        throw new Error(`Sync state changed for ${changed[0].relativePath}; review a new plan before resuming.`)
      }
    }

    const rebuiltPlan: DeviceSyncPlan = {
      ...fresh,
      actions,
      summary: summaryFor(actions, fresh.summary.pcBefore, fresh.summary.deviceBefore),
    }
    return {
      ...journal,
      plan: rebuiltPlan,
      writeCompleteState: false,
      actions: actions.map(action => ({
        id: action.id,
        kind: action.kind,
        relativePath: action.relativePath,
        sourcePath: action.sourcePath,
        destinationPath: action.destinationPath,
        status: 'pending',
      })),
      artwork: journal.plan.actions.length === 0 ? journal.artwork : [],
    }
  }

  private artworkSummaryFromJournal(journal: SyncJournalYaml): DeviceArtworkOptimizationSummary {
    const summary = emptyArtworkSummary()
    for (const step of journal.artwork) {
      summary.scanned += 1
      if (step.status === 'failed') {
        summary.failed += 1
      } else if (step.outcome === 'optimized') {
        summary.optimized += 1
        summary.bytesSaved += step.bytesSaved ?? 0
      } else if (step.status === 'completed') {
        summary.skipped += 1
      }
    }
    return summary
  }

  private recordInlineArtworkOptimization(
    journal: SyncJournalYaml,
    relativePath: string,
    filePath: string,
    outcome: DeviceCopyArtworkOutcome,
    artworkById?: Map<string, SyncJournalStep>,
  ): SyncJournalStep {
    const stepId = `artwork:${keyForRelativePath(relativePath)}`
    let step = artworkById
      ? artworkById.get(stepId)
      : journal.artwork.find(item => item.id === stepId)
    if (!step) {
      step = {
        id: stepId,
        kind: 'optimize_artwork',
        relativePath,
        sourcePath: filePath,
        destinationPath: filePath,
        status: 'pending',
      }
      journal.artwork.push(step)
      artworkById?.set(stepId, step)
    } else {
      step.sourcePath = filePath
      step.destinationPath = filePath
    }
    this.setJournalStepCompleted(journal, step, outcome.optimized ? 'optimized' : 'skipped', outcome.bytesSaved)
    return step
  }

  private toPendingJournal(journal: SyncJournalYaml, trusted: boolean): DevicePendingJournal {
    const allSteps = [...journal.actions, ...journal.artwork]
    const current = allSteps.find(step => step.status === 'running') ?? allSteps.find(step => step.status === 'failed')
    return {
      id: journal.id,
      deviceId: journal.plan.deviceId,
      deviceName: journal.plan.deviceName,
      deviceRoot: journal.deviceRoot,
      planId: journal.plan.id,
      mode: journal.plan.mode,
      status: journal.status,
      phase: journal.phase,
      startedAt: journal.startedAt,
      updatedAt: journal.updatedAt,
      totalActions: allSteps.length,
      completedActions: allSteps.filter(step => step.status === 'completed').length,
      failedActions: allSteps.filter(step => step.status === 'failed').length,
      currentPath: current?.relativePath ?? null,
      artwork: this.artworkSummaryFromJournal(journal),
      resumeDisposition: trusted ? 'ready' : 'legacy_blocked',
      blockedReason: trusted ? null : 'Legacy journal stored on removable media must be discarded and replanned.',
    }
  }

  private setJournalStepRunning(journal: SyncJournalYaml, step: SyncJournalStep, phase: DeviceSyncPhase): string {
    const updatedAt = nowIso()
    step.status = 'running'
    step.startedAt = updatedAt
    delete step.completedAt
    delete step.error
    delete step.outcome
    delete step.bytesSaved
    journal.status = 'running'
    journal.phase = phase
    journal.updatedAt = updatedAt
    return updatedAt
  }

  private setJournalStepCompleted(
    journal: SyncJournalYaml,
    step: SyncJournalStep,
    outcome: JournalStepOutcome,
    bytesSaved?: number,
  ): string {
    const updatedAt = nowIso()
    step.status = 'completed'
    step.outcome = outcome
    step.completedAt = updatedAt
    if (bytesSaved && bytesSaved > 0) step.bytesSaved = bytesSaved
    else delete step.bytesSaved
    delete step.error
    journal.updatedAt = updatedAt
    return updatedAt
  }

  private setJournalStepFailed(journal: SyncJournalYaml, step: SyncJournalStep, err: unknown): string {
    const updatedAt = nowIso()
    step.status = 'failed'
    step.error = err instanceof Error ? err.message : String(err)
    step.completedAt = updatedAt
    journal.status = 'failed'
    journal.updatedAt = updatedAt
    return updatedAt
  }

  private failedSteps(journal: SyncJournalYaml): DeviceSyncFailure[] {
    return [...journal.actions, ...journal.artwork]
      .filter(step => step.status === 'failed')
      .map(step => ({
        actionId: step.id,
        path: step.sourcePath ?? step.destinationPath ?? step.relativePath,
        error: step.error ?? 'Operation failed',
      }))
  }

  private async executeJournal(
    row: DeviceRow,
    plan: DeviceSyncPlan,
    deviceRoot: string,
    deviceMusicRoot: string,
    journalPath: string,
    journal: SyncJournalYaml,
    deviceFilesHint?: string[],
  ): Promise<DeviceSyncApplyResult> {
    const affectedPcFolderIds = new Set<number>()
    const trash = new DeviceTrashBatch(this.deviceTrashRoot(deviceRoot), journal.runId)
    try {
      const copiedIntoPcTarget = await this.executeSyncJournalActions(
        plan,
        journalPath,
        journal,
        {
          deviceRoot,
          deviceMusicRoot,
          pcTargetPath: plan.pcTargetPath,
          runId: journal.runId,
          affectedPcFolderIds,
          artworkMaxEdge: row.artwork_max_edge,
          trash,
        },
      )
      await this.cleanupFoldersAfterSyncDeletes(row, journal, deviceMusicRoot, trash)
      await trash.flush().catch(err => {
        console.warn('[devices] could not write the device trash log:', errorMessage(err))
      })

      let failed = this.failedSteps(journal)
      if (failed.length === 0) {
        this.registeredLibraryPath(plan.pcTargetPath)
        this.broadcastSyncProgress(plan, 'refreshing', journal.actions.length, journal.actions.length)
        if (copiedIntoPcTarget && plan.pcTargetPath && !journal.pcTargetImported) {
          await this.importPcTarget(plan.pcTargetPath)
          const updatedAt = nowIso()
          journal.pcTargetImported = true
          journal.updatedAt = updatedAt
          await appendSyncJournalEvents(journalPath, [{
            type: 'pc_target_imported',
            epoch: journal.eventsEpoch,
            updatedAt,
          }])
        }
        for (const folderId of affectedPcFolderIds) {
          const folder = getRepos().folders.getById(folderId)
          if (folder) {
            getRepos().folders.updateTrackCount(folder.id, getRepos().tracks.countByFolder(folder.id))
          }
        }

        failed = this.failedSteps(journal)
      }

      const completedAt = nowIso()
      const result: DeviceSyncApplyResult = {
        planId: plan.id,
        deviceId: plan.deviceId,
        applied: journal.actions.filter(step => step.status === 'completed').length,
        failed,
        summary: plan.summary,
        artwork: this.artworkSummaryFromJournal(journal),
        completedAt,
      }

      if (failed.length === 0) {
        this.registeredLibraryPath(plan.pcTargetPath)
        this.broadcastSyncProgress(plan, 'writing_state', journal.actions.length, journal.actions.length)
        await this.writeSuccessfulState(row, plan, result)
        this.finishSyncRun(journal.runId, 'success', completedAt, result)
        journal.status = 'completed'
        journal.phase = 'complete'
        journal.completedAt = completedAt
        journal.updatedAt = completedAt
        journal.result = result
        await this.writeCompactedJournal(journalPath, journal)
        await unlink(journalPath).catch(() => undefined)
      } else {
        this.finishSyncRun(journal.runId, 'failed', completedAt, result)
        journal.status = 'failed'
        journal.completedAt = completedAt
        journal.updatedAt = completedAt
        journal.result = result
        await this.writeCompactedJournal(journalPath, journal)
      }

      broadcast('library:changed', { reason: 'device-sync' })
      this.broadcastSyncProgress(plan, 'complete', journal.actions.length, journal.actions.length)
      return result
    } catch (err) {
      const completedAt = nowIso()
      const result: DeviceSyncApplyResult = {
        planId: plan.id,
        deviceId: plan.deviceId,
        applied: journal.actions.filter(step => step.status === 'completed').length,
        failed: [
          ...this.failedSteps(journal),
          {
            actionId: 'sync',
            path: row.root_path,
            error: err instanceof Error ? err.message : String(err),
          },
        ],
        summary: plan.summary,
        artwork: this.artworkSummaryFromJournal(journal),
        completedAt,
      }
      this.finishSyncRun(journal.runId, 'failed', completedAt, result)
      journal.status = 'failed'
      journal.completedAt = completedAt
      journal.updatedAt = completedAt
      journal.result = result
      await this.writeCompactedJournal(journalPath, journal).catch(() => undefined)
      await trash.flush().catch(() => undefined)
      return result
    }
  }

  private async executeSyncJournalActions(
    plan: DeviceSyncPlan,
    journalPath: string,
    journal: SyncJournalYaml,
    ctx: {
      deviceRoot: string
      deviceMusicRoot: string
      pcTargetPath: string
      runId: string
      affectedPcFolderIds: Set<number>
      artworkMaxEdge: number
      trash: DeviceTrashBatch
    },
  ): Promise<boolean> {
    const actionById = new Map(plan.actions.map(action => [action.id, action]))
    const artworkById = new Map(journal.artwork.map(step => [step.id, step]))
    let copiedIntoPcTarget = journal.actions.some(step =>
      step.status === 'completed' && (step.kind === 'copy_device_to_pc' || step.kind === 'replace_pc')
    )
    let completed = journal.actions.reduce(
      (count, item) => (item.status === 'completed' ? count + 1 : count),
      0,
    )
    const total = journal.actions.length

    for (const step of journal.actions) {
      if (step.status === 'completed') continue
      const action = actionById.get(step.id)
      if (!action || action.kind === 'skip_conflict') {
        const completedAt = this.setJournalStepCompleted(journal, step, 'skipped')
        completed += 1
        await appendSyncJournalEvents(journalPath, [{
          type: 'step_completed',
          epoch: journal.eventsEpoch,
          list: 'actions',
          stepId: step.id,
          outcome: 'skipped',
          completedAt,
        }])
        continue
      }

      const phase = action.kind === 'delete_device' || action.kind === 'delete_pc' ? 'deleting' : 'copying'
      this.broadcastSyncProgress(plan, phase, completed, total, action.sourcePath ?? action.relativePath, {
        title: action.title,
        kind: action.kind,
      })
      const startedAt = this.setJournalStepRunning(journal, step, phase)
      await appendSyncJournalEvents(journalPath, [{
        type: 'step_running',
        epoch: journal.eventsEpoch,
        list: 'actions',
        stepId: step.id,
        phase,
        updatedAt: startedAt,
      }])

      const postEvents: SyncJournalEvent[] = []
      try {
        const result = await this.applyAction(action, ctx)
        if (result.deviceArtwork && action.destinationPath) {
          const artworkStep = this.recordInlineArtworkOptimization(
            journal,
            action.relativePath,
            action.destinationPath,
            result.deviceArtwork,
            artworkById,
          )
          postEvents.push({
            type: 'artwork_upsert_completed',
            epoch: journal.eventsEpoch,
            stepId: artworkStep.id,
            relativePath: artworkStep.relativePath,
            sourcePath: artworkStep.sourcePath ?? action.destinationPath,
            destinationPath: artworkStep.destinationPath ?? action.destinationPath,
            outcome: artworkStep.outcome === 'optimized' ? 'optimized' : 'skipped',
            completedAt: artworkStep.completedAt ?? journal.updatedAt,
            ...(artworkStep.bytesSaved && artworkStep.bytesSaved > 0 ? { bytesSaved: artworkStep.bytesSaved } : {}),
          })
        }
        if (action.kind === 'copy_device_to_pc' || action.kind === 'replace_pc') {
          copiedIntoPcTarget = true
        }
        const completedAt = this.setJournalStepCompleted(journal, step, 'applied')
        completed += 1
        postEvents.push({
          type: 'step_completed',
          epoch: journal.eventsEpoch,
          list: 'actions',
          stepId: step.id,
          outcome: 'applied',
          completedAt,
        })
      } catch (err) {
        const completedAt = this.setJournalStepFailed(journal, step, err)
        postEvents.push({
          type: 'step_failed',
          epoch: journal.eventsEpoch,
          list: 'actions',
          stepId: step.id,
          error: step.error ?? errorMessage(err),
          completedAt,
        })
      }
      await appendSyncJournalEvents(journalPath, postEvents)
    }

    return copiedIntoPcTarget
  }

  private async optimizeArtworkForJournal(
    plan: DeviceSyncPlan,
    deviceMusicRoot: string,
    artworkMaxEdge: number,
    journalPath: string,
    journal: SyncJournalYaml,
    deviceFilesHint?: string[],
  ): Promise<void> {
    const files = deviceFilesHint !== undefined
      ? deviceFilesHint
      : await this.collectAudioFiles(plan.deviceId, deviceMusicRoot, false)
    const activeRelativePaths = new Set<string>()
    const artworkByPath = new Map(journal.artwork.map(step => [keyForRelativePath(step.relativePath), step]))

    let prepared = 0
    for (const file of files) {
      const relativePath = toPosixRelative(deviceMusicRoot, file)
      const relKey = keyForRelativePath(relativePath)
      activeRelativePaths.add(relKey)
      if (!artworkByPath.has(relKey)) {
        const step: SyncJournalStep = {
          id: `artwork:${relKey}`,
          kind: 'optimize_artwork',
          relativePath,
          sourcePath: file,
          destinationPath: file,
          status: 'pending',
        }
        journal.artwork.push(step)
        artworkByPath.set(relKey, step)
      }
      prepared += 1
      if (shouldYieldArtworkAnalysis(prepared, files.length)) {
        await yieldToEventLoop()
      }
    }

    for (const step of journal.artwork) {
      if (step.status === 'completed') continue
      if (!activeRelativePaths.has(keyForRelativePath(step.relativePath))) {
        this.setJournalStepCompleted(journal, step, 'skipped')
      }
    }

    await this.writeCompactedJournal(journalPath, journal)

    const total = journal.artwork.length
    const isProcessedStatus = (status: JournalStepStatus): boolean =>
      status === 'completed' || status === 'failed'
    let processedCount = countProcessedArtworkSteps(journal.artwork)

    let processed = 0
    const pendingEvents: SyncJournalEvent[] = []
    const flushPendingEvents = async (): Promise<void> => {
      if (pendingEvents.length === 0) return
      const batch = pendingEvents.splice(0, pendingEvents.length)
      await appendSyncJournalEvents(journalPath, batch)
    }

    for (const step of journal.artwork) {
      if (step.status === 'completed') continue

      const transition = <T>(fn: () => T): T => {
        const wasProcessed = isProcessedStatus(step.status)
        const value = fn()
        const isNowProcessed = isProcessedStatus(step.status)
        if (wasProcessed !== isNowProcessed) {
          processedCount += isNowProcessed ? 1 : -1
        }
        return value
      }

      const filePath = fromPosix(deviceMusicRoot, step.relativePath)
      try {
        assertInside(deviceMusicRoot, resolve(filePath))
        if (!existsSync(filePath) || !this.sourceArtworkNeedsLimit(filePath, artworkMaxEdge)) {
          // Read-only probe: the file is gone or its artwork is already within the
          // limit. Mark it skipped without copying the whole audio file to a temp,
          // which is what made the on-sync pass far slower than the direct optimize.
          const completedAt = transition(() => this.setJournalStepCompleted(journal, step, 'skipped'))
          pendingEvents.push({
            type: 'step_completed',
            epoch: journal.eventsEpoch,
            list: 'artwork',
            stepId: step.id,
            outcome: 'skipped',
            completedAt,
          })
        } else {
          const startedAt = transition(() => this.setJournalStepRunning(journal, step, 'optimizing_artwork'))
          pendingEvents.push({
            type: 'step_running',
            epoch: journal.eventsEpoch,
            list: 'artwork',
            stepId: step.id,
            phase: 'optimizing_artwork',
            updatedAt: startedAt,
          })
          await flushPendingEvents()
          this.broadcastSyncProgress(
            plan,
            'optimizing_artwork',
            processedCount,
            total,
            step.relativePath,
          )
          const outcome = await this.optimizeArtworkAtomically(filePath, artworkMaxEdge)
          const completedAt = transition(() => this.setJournalStepCompleted(
            journal,
            step,
            outcome.optimized ? 'optimized' : 'skipped',
            outcome.bytesSaved,
          ))
          await appendSyncJournalEvents(journalPath, [{
            type: 'step_completed',
            epoch: journal.eventsEpoch,
            list: 'artwork',
            stepId: step.id,
            outcome: outcome.optimized ? 'optimized' : 'skipped',
            completedAt,
            ...(outcome.bytesSaved > 0 ? { bytesSaved: outcome.bytesSaved } : {}),
          }])
        }
      } catch (err) {
        const completedAt = transition(() => this.setJournalStepFailed(journal, step, err))
        pendingEvents.push({
          type: 'step_failed',
          epoch: journal.eventsEpoch,
          list: 'artwork',
          stepId: step.id,
          error: step.error ?? errorMessage(err),
          completedAt,
        })
      }

      processed += 1
      this.broadcastSyncProgress(
        plan,
        'optimizing_artwork',
        processedCount,
        total,
        step.relativePath,
      )
      if (shouldYieldArtworkAnalysis(processed, total)) {
        await flushPendingEvents()
        await yieldToEventLoop()
      }
    }
    await flushPendingEvents()
    this.broadcastSyncProgress(
      plan,
      'optimizing_artwork',
      processedCount,
      total,
      undefined,
      undefined,
      true,
    )
  }

  private async optimizeArtworkAtomically(
    filePath: string,
    artworkMaxEdge: number,
  ): Promise<DeviceCopyArtworkOutcome> {
    const tmpPath = artworkOptimizationTempPath(filePath)
    await copyFile(filePath, tmpPath)
    try {
      const outcome = await this.optimizeArtworkFile(tmpPath, artworkMaxEdge)
      if (!outcome.optimized) {
        await unlink(tmpPath).catch(() => undefined)
        return outcome
      }
      await rename(tmpPath, filePath)
      return outcome
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined)
      throw err
    }
  }

  private deviceAlbums(tracks: DeviceTrack[]): DeviceAlbumSummary[] {
    const byAlbum = new Map<string, DeviceTrack[]>()
    for (const track of tracks) {
      const album = track.album || 'Unknown Album'
      const artist = track.albumArtist || track.artist || 'Unknown Artist'
      const key = idForValue(`${artist}/${album}`)
      const group = byAlbum.get(key) ?? []
      group.push(track)
      byAlbum.set(key, group)
    }

    return [...byAlbum.entries()]
      .map(([id, albumTracks]) => {
        const first = albumTracks[0]
        return {
          id,
          title: first?.album || 'Unknown Album',
          artist: first?.albumArtist || first?.artist || 'Unknown Artist',
          trackCount: albumTracks.length,
          duration: albumTracks.reduce((sum, track) => sum + track.duration, 0),
          fileSize: albumTracks.reduce((sum, track) => sum + (track.fileSize ?? 0), 0),
          tracks: albumTracks.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
        }
      })
      .sort((a, b) => a.title.localeCompare(b.title) || a.artist.localeCompare(b.artist))
  }

  private deviceArtists(tracks: DeviceTrack[]): DeviceArtistSummary[] {
    const byArtist = new Map<string, DeviceTrack[]>()
    for (const track of tracks) {
      const artist = track.artist || track.albumArtist || 'Unknown Artist'
      const key = idForValue(artist)
      const group = byArtist.get(key) ?? []
      group.push(track)
      byArtist.set(key, group)
    }

    return [...byArtist.entries()]
      .map(([id, artistTracks]) => {
        const albums = new Set(artistTracks.map(track => track.album || 'Unknown Album'))
        return {
          id,
          name: artistTracks[0]?.artist || artistTracks[0]?.albumArtist || 'Unknown Artist',
          albumCount: albums.size,
          trackCount: artistTracks.length,
          duration: artistTracks.reduce((sum, track) => sum + track.duration, 0),
          fileSize: artistTracks.reduce((sum, track) => sum + (track.fileSize ?? 0), 0),
          tracks: artistTracks.sort((a, b) => a.album.localeCompare(b.album) || a.relativePath.localeCompare(b.relativePath)),
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  private async scanDevicePlaylists(row: DeviceRow, tracks: DeviceTrack[]): Promise<DevicePlaylistSummary[]> {
    const root = resolve(row.root_path)
    const musicRoot = this.deviceMusicRoot(row)
    const trackByKey = new Map(tracks.map(track => [track.key, track]))
    const files = await this.collectPlaylistFiles(root)
    const playlists: DevicePlaylistSummary[] = []
    const entryCache = new Map<string, DeviceTrack | null>()

    for (const file of files) {
      let content = ''
      try {
        content = await readFile(file, 'utf8')
      } catch {
        continue
      }

      const playlistTracks: DeviceTrack[] = []
      let missingCount = 0
      const fileDir = dirname(file)
      for (const line of content.split(/\r?\n/)) {
        const raw = line.trim()
        if (!raw || raw.startsWith('#')) continue
        const cacheKey = `${fileDir}\0${raw}`
        let track = entryCache.get(cacheKey)
        if (track === undefined) {
          track = this.resolvePlaylistEntry(raw, file, root, musicRoot, trackByKey)
          entryCache.set(cacheKey, track)
        }
        if (track) playlistTracks.push(track)
        else missingCount += 1
      }

      const relativePath = toPosixRelative(root, file)
      playlists.push({
        id: idForValue(relativePath),
        name: basename(file, extname(file)),
        relativePath,
        trackCount: playlistTracks.length,
        missingCount,
        tracks: playlistTracks,
      })
    }

    return playlists.sort((a, b) => a.name.localeCompare(b.name) || a.relativePath.localeCompare(b.relativePath))
  }

  private async collectPlaylistFiles(root: string): Promise<string[]> {
    const out: string[] = []
    const walk = async (dir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }

      for (const entry of entries) {
        if (entry.name === ROCKBOX_DIR || entry.name === APP_STATE_DIR) continue
        if (entry.name.startsWith('.')) continue
        const full = resolve(dir, entry.name)
        if (!isInside(root, full)) continue
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          await walk(full)
        } else if (entry.isFile() && PLAYLIST_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
          out.push(full)
        }
      }
    }
    await walk(root)
    return out
  }

  private async directorySize(rootPath: string): Promise<number> {
    const root = resolve(rootPath)
    let total = 0

    const walk = async (dir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }

      for (const entry of entries) {
        const full = resolve(dir, entry.name)
        if (!isInside(root, full)) continue

        const entryStat = await lstat(full).catch(() => null)
        if (!entryStat || entryStat.isSymbolicLink()) continue
        if (entryStat.isDirectory()) {
          await walk(full)
        } else if (entryStat.isFile()) {
          total += entryStat.size
        }
      }
    }

    await walk(root)
    return total
  }

  private async deviceStorage(row: DeviceRow, tracks: DeviceTrack[]): Promise<DeviceStorageSummary> {
    const musicBytes = tracks.reduce((sum, track) => sum + (track.fileSize ?? 0), 0)
    const rockboxRoot = join(row.root_path, ROCKBOX_DIR)
    const rockboxBytes = (await pathExists(rockboxRoot))
      ? await this.directorySize(rockboxRoot).catch(() => 0)
      : 0

    try {
      const fsStats = await statfs(row.root_path)
      const blockSize = Math.max(0, Number(fsStats.bsize) || 0)
      const totalBytes = Math.max(0, Number(fsStats.blocks) * blockSize)
      const freeBytes = Math.max(0, Number(fsStats.bavail) * blockSize)
      const usedBytes = Math.max(0, totalBytes - freeBytes)
      return {
        totalBytes,
        usedBytes,
        freeBytes,
        musicBytes,
        rockboxBytes,
        otherBytes: Math.max(0, usedBytes - musicBytes - rockboxBytes),
        scannedAt: nowIso(),
        error: null,
      }
    } catch (err) {
      return {
        ...emptyStorageSummary(errorMessage(err)),
        musicBytes,
        rockboxBytes,
      }
    }
  }

  private async deviceCapacity(row: DeviceRow): Promise<DeviceCapacitySummary> {
    if (!(await pathExists(row.root_path))) {
      return emptyCapacitySummary('Device is offline')
    }

    try {
      const fsStats = await statfs(row.root_path)
      const blockSize = Math.max(0, Number(fsStats.bsize) || 0)
      const totalBytes = Math.max(0, Number(fsStats.blocks) * blockSize)
      const freeBytes = Math.max(0, Number(fsStats.bavail) * blockSize)
      return {
        totalBytes,
        usedBytes: Math.max(0, totalBytes - freeBytes),
        freeBytes,
        scannedAt: nowIso(),
        error: null,
      }
    } catch (err) {
      return emptyCapacitySummary(errorMessage(err))
    }
  }

  private resolvePlaylistEntry(
    rawEntry: string,
    playlistPath: string,
    deviceRoot: string,
    musicRoot: string,
    trackByKey: Map<string, DeviceTrack>,
  ): DeviceTrack | null {
    let value = rawEntry.trim()
    if (/^https?:\/\//i.test(value)) return null
    if (/^file:/i.test(value)) {
      try {
        value = decodeURIComponent(new URL(value).pathname)
      } catch {
        return null
      }
    }
    value = value.split('\\').join('/')

    const candidates: string[] = []
    if (/^[a-zA-Z]:\//.test(value)) {
      candidates.push(resolve(value))
    } else if (value.startsWith('/')) {
      const relative = value.replace(/^\/+/, '')
      candidates.push(resolve(deviceRoot, relative))
      candidates.push(resolve(musicRoot, relative))
    } else {
      candidates.push(resolve(dirname(playlistPath), value))
      candidates.push(resolve(musicRoot, value))
    }

    for (const candidate of candidates) {
      if (!isInside(musicRoot, candidate)) continue
      const key = keyForRelativePath(toPosixRelative(musicRoot, candidate))
      const track = trackByKey.get(key)
      if (track) return track
    }

    return null
  }

  private async installRockboxThemeSource(rockboxRoot: string, sourcePath: string): Promise<RockboxThemeInstallSourceResult> {
    let tempDir: string | null = null
    try {
      const source = resolve(sourcePath)
      const sourceStat = await lstat(source)
      if (sourceStat.isSymbolicLink()) throw new Error('Symlink sources are not supported')

      let installRoot = source
      if (sourceStat.isFile()) {
        if (extname(source).toLowerCase() !== '.zip') {
          throw new Error('Only folders and .zip files can be installed as Rockbox themes')
        }
        tempDir = await mkdtemp(join(tmpdir(), 'crate-rockbox-theme-'))
        const extractZipModule = await import('extract-zip')
        const extractZip = (extractZipModule.default ?? extractZipModule) as typeof import('extract-zip')
        await extractZip(source, { dir: tempDir })
        installRoot = tempDir
      } else if (!sourceStat.isDirectory()) {
        throw new Error('Theme source must be a folder or .zip file')
      }

      const installFiles = await this.collectRockboxInstallFiles(installRoot)
      if (installFiles.length === 0) {
        return {
          sourcePath,
          status: 'skipped',
          themeNames: [],
          filesCopied: 0,
          error: 'No Rockbox theme files were found',
        }
      }

      for (const file of installFiles) {
        const destination = fromPosix(rockboxRoot, file.destinationRelativePath)
        assertInside(rockboxRoot, resolve(destination))
        await this.copyPreservingMtime(file.sourcePath, destination)
      }

      const themeNames = [...new Set(installFiles.map(file => file.themeName).filter((name): name is string => Boolean(name)))]
      return {
        sourcePath,
        status: 'installed',
        themeNames,
        filesCopied: installFiles.length,
        error: null,
      }
    } catch (err) {
      return {
        sourcePath,
        status: 'failed',
        themeNames: [],
        filesCopied: 0,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async deleteRockboxThemePath(rockboxRoot: string, relativePath: string): Promise<RockboxThemeDeleteFileResult> {
    const normalized = relativePath.split('\\').join('/').replace(/^\/+/, '')
    const target = fromPosix(rockboxRoot, normalized)
    try {
      assertInside(resolve(rockboxRoot), resolve(target))
      if (!existsSync(target)) {
        return { path: normalized, status: 'missing', error: null }
      }
      await rm(target, { recursive: true, force: false })
      return { path: normalized, status: 'deleted', error: null }
    } catch (err) {
      return {
        path: normalized,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private async collectRockboxInstallFiles(sourceRoot: string): Promise<RockboxInstallFile[]> {
    const root = resolve(sourceRoot)
    const sourceFiles = await this.collectRegularInstallFiles(root)
    const relEntries = sourceFiles.map(sourcePath => ({
      sourcePath,
      parts: toPosixRelative(root, sourcePath).split('/').filter(Boolean),
    }))
    const wrapper =
      relEntries.length > 0 &&
      relEntries.every(entry => entry.parts.length > 1 && entry.parts[0] === relEntries[0].parts[0]) &&
      !ROCKBOX_TOP_LEVEL_DIRS.has(relEntries[0].parts[0].toLowerCase()) &&
      relEntries[0].parts[0].toLowerCase() !== ROCKBOX_DIR
        ? relEntries[0].parts[0]
        : null
    const looseThemeName = sanitizeThemeName(
      relEntries.find(entry => extname(entry.parts.at(-1) ?? '').toLowerCase() === '.cfg')?.parts.at(-1) ??
      basename(root),
    )

    const installFiles: RockboxInstallFile[] = []
    const seenDestinations = new Set<string>()
    for (const entry of relEntries) {
      const mapped = this.mapRockboxInstallFile(
        entry.sourcePath,
        wrapper && entry.parts[0] === wrapper ? entry.parts.slice(1) : entry.parts,
        looseThemeName,
      )
      if (!mapped) continue
      if (seenDestinations.has(mapped.destinationRelativePath)) continue
      seenDestinations.add(mapped.destinationRelativePath)
      installFiles.push(mapped)
    }

    return installFiles
  }

  private async collectRegularInstallFiles(root: string): Promise<string[]> {
    const out: string[] = []
    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (isRockboxIgnoredEntryName(entry.name)) continue
        const full = resolve(dir, entry.name)
        if (!isInside(root, full)) throw new Error(`Invalid source path: ${entry.name}`)
        const entryStat = await lstat(full)
        if (entryStat.isSymbolicLink()) throw new Error(`Symlink entries are not supported: ${entry.name}`)
        if (entryStat.isDirectory()) {
          await walk(full)
        } else if (entryStat.isFile()) {
          out.push(full)
        }
      }
    }
    await walk(root)
    return out
  }

  private mapRockboxInstallFile(sourcePath: string, originalParts: string[], looseThemeName: string): RockboxInstallFile | null {
    let parts = [...originalParts]
    const rockboxIndex = parts.findIndex(part => part.toLowerCase() === ROCKBOX_DIR)
    if (rockboxIndex >= 0) {
      parts = parts.slice(rockboxIndex + 1)
    } else {
      const firstRockboxDir = parts.findIndex(part => ROCKBOX_TOP_LEVEL_DIRS.has(part.toLowerCase()))
      if (firstRockboxDir > 0) parts = parts.slice(firstRockboxDir)
    }

    const fileName = parts.at(-1)
    if (!fileName) return null
    if (parts.some(part => isRockboxIgnoredEntryName(part))) return null
    const ext = extname(fileName).toLowerCase()
    const top = parts[0]?.toLowerCase()

    if (top && ROCKBOX_TOP_LEVEL_DIRS.has(top)) {
      if (top === 'themes' && ext !== '.cfg') return null
      const destination = this.normalizeRockboxDestinationParts([top, ...parts.slice(1)])
      if (!destination) return null
      return {
        sourcePath,
        destinationRelativePath: destination,
        themeName: top === 'themes' && ext === '.cfg'
          ? sanitizeThemeName(fileName)
          : top === 'wps' && ROCKBOX_SKIN_EXTENSIONS.has(ext)
            ? sanitizeThemeName(fileName)
            : null,
      }
    }

    if (ext === '.cfg') {
      return {
        sourcePath,
        destinationRelativePath: `themes/${fileName}`,
        themeName: sanitizeThemeName(fileName),
      }
    }

    if (ROCKBOX_SKIN_EXTENSIONS.has(ext)) {
      return {
        sourcePath,
        destinationRelativePath: `wps/${fileName}`,
        themeName: sanitizeThemeName(fileName),
      }
    }

    if (ROCKBOX_ASSET_EXTENSIONS.has(ext)) {
      const assetParts = parts.filter(part => part !== '.' && part !== '..')
      const destination = this.normalizeRockboxDestinationParts(['wps', looseThemeName, ...assetParts])
      if (!destination) return null
      return {
        sourcePath,
        destinationRelativePath: destination,
        themeName: looseThemeName,
      }
    }

    return null
  }

  private normalizeRockboxDestinationParts(parts: string[]): string | null {
    if (parts.length < 2) return null
    const normalized = parts.map((part, index) => index === 0 ? part.toLowerCase() : part)
    const top = normalized[0]
    if (!ROCKBOX_TOP_LEVEL_DIRS.has(top)) return null
    if (normalized.some(part => !part || part === '.' || part === '..' || part.includes('\u0000') || part.includes('/') || part.includes('\\'))) {
      return null
    }
    return normalized.join('/')
  }

  private invalidateDeviceVersionsCache(deviceId?: string): void {
    if (deviceId === undefined) {
      this.deviceVersionsCache.clear()
      this.deviceVersionsGlobalEpoch += 1
      return
    }
    this.deviceVersionsCache.delete(deviceId)
    this.deviceVersionsEpoch.set(deviceId, (this.deviceVersionsEpoch.get(deviceId) ?? 0) + 1)
  }

  private async deviceVersionsAsync(row: DeviceRow): Promise<DeviceVersionInfo> {
    const cached = this.deviceVersionsCache.get(row.id)
    if (cached && cached.rootPath === row.root_path && cached.hasRockbox === row.has_rockbox) {
      return { ...cached.versions }
    }
    const globalEpoch = this.deviceVersionsGlobalEpoch
    const deviceEpoch = this.deviceVersionsEpoch.get(row.id) ?? 0
    const stateDir = join(row.root_path, APP_STATE_DIR)
    const [deviceYaml, machineStateVersion, rockboxVersion, firmwareVersion] = await Promise.all([
      readYamlFile<DeviceYaml>(join(stateDir, 'device.yaml')),
      this.detectMachineStateVersion(stateDir),
      this.detectRockboxVersion(row.root_path),
      this.detectFirmwareVersion(row.root_path),
    ])
    const versions: DeviceVersionInfo = {
      crateStateVersion: typeof deviceYaml?.version === 'number' ? deviceYaml.version : null,
      machineStateVersion,
      rockboxVersion,
      firmwareVersion,
    }
    if (
      this.deviceVersionsGlobalEpoch === globalEpoch &&
      (this.deviceVersionsEpoch.get(row.id) ?? 0) === deviceEpoch
    ) {
      this.deviceVersionsCache.set(row.id, {
        rootPath: row.root_path,
        hasRockbox: row.has_rockbox,
        versions,
      })
    }
    return { ...versions }
  }

  private async detectMachineStateVersion(stateDir: string): Promise<number | null> {
    const machinesDir = join(stateDir, 'machines')
    if (!(await pathExists(machinesDir))) return null
    let version: number | null = null
    try {
      for (const entry of await readdir(machinesDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.yaml')) continue
        const machine = await readYamlFile<MachineYaml>(join(machinesDir, entry.name))
        if (typeof machine?.version !== 'number') continue
        version = version == null ? machine.version : Math.max(version, machine.version)
      }
    } catch {
      return version
    }
    return version
  }

  private async detectRockboxVersion(rootPath: string): Promise<string | null> {
    for (const parts of ROCKBOX_VERSION_FILES) {
      const text = await readTextProbeAsync(join(rootPath, ...parts))
      if (!text) continue
      const version = extractVersionFromText(text, /rockbox/i)
      if (version) return version
    }
    return null
  }

  private async detectFirmwareVersion(rootPath: string): Promise<string | null> {
    for (const parts of FIRMWARE_VERSION_FILES) {
      const text = await readTextProbeAsync(join(rootPath, ...parts))
      if (!text) continue
      const version = extractVersionFromText(text)
      if (version) return version
    }
    return null
  }

  private setPortableState(deviceId: string, writable: boolean | null, error: string | null): void {
    this.portableStateCache.set(deviceId, {
      writable,
      error,
      lastCheckedAt: nowIso(),
    })
  }

  private portableStateFor(row: DeviceRow): DevicePortableState {
    return this.portableStateCache.get(row.id) ?? {
      writable: null,
      error: null,
      lastCheckedAt: null,
    }
  }

  private async assertPortableStateWritable(row: DeviceRow): Promise<void> {
    const stateDir = join(row.root_path, APP_STATE_DIR)
    const probePath = join(stateDir, `.write-test-${randomUUID()}.tmp`)
    try {
      await mkdir(stateDir, { recursive: true })
      await this.sweepStaleWriteTests(stateDir)
      await writeFile(probePath, 'ok', 'utf8')
      await unlink(probePath).catch(() => undefined)
      this.setPortableState(row.id, true, null)
    } catch (err) {
      await unlink(probePath).catch(() => undefined)
      const message = `No se puede sincronizar porque .crate no es escribible en el dispositivo: ${errorMessage(err)}`
      this.setPortableState(row.id, false, message)
      await this.publishVolumeSnapshot(true)
      throw new Error(message)
    }
  }

  private async sweepStaleWriteTests(stateDir: string): Promise<void> {
    const oneHourMs = 60 * 60 * 1000
    const cutoff = Date.now() - oneHourMs
    let entries
    try {
      entries = await readdir(stateDir)
    } catch {
      return
    }
    for (const name of entries) {
      if (!name.startsWith('.write-test-') || !name.endsWith('.tmp')) continue
      const full = join(stateDir, name)
      try {
        const st = await stat(full)
        if (st.mtimeMs < cutoff) await unlink(full).catch(() => undefined)
      } catch {
        /* file vanished between readdir and stat — ignore */
      }
    }
  }

  private syncPortableWriteError(err: unknown): Error {
    if (isPortableWriteError(err)) {
      return new Error(`No se puede sincronizar porque .crate no es escribible en el dispositivo: ${errorMessage(err)}`)
    }
    return err instanceof Error ? err : new Error(String(err))
  }

  // Pure: no filesystem I/O. The two drive-touching fields (isAvailable, versions)
  // are resolved off the event loop by rowToRecordAsync and passed in, so callers
  // on the device read path never block the main thread on a sleeping drive.
  private rowToRecord(row: DeviceRow, isAvailable: boolean, versions: DeviceVersionInfo): DeviceRecord {
    return {
      id: row.id,
      name: row.name,
      rootPath: row.root_path,
      musicRoot: row.music_root,
      defaultMode: row.sync_mode,
      syncBase: validateSyncBase(row.sync_base),
      pcTargetPath: row.pc_target_path,
      artworkMaxEdge: clampDeviceArtworkEdge(row.artwork_max_edge),
      hasRockbox: row.has_rockbox === 1,
      isAvailable,
      trackCount: row.track_count,
      sourceLibraryIds: this.deviceLibraryIds(row.id),
      versions,
      portableState: this.portableStateFor(row),
      lastSeenAt: row.last_seen_at,
      lastScanAt: row.last_scan_at,
      lastSyncAt: row.last_sync_at,
    }
  }

  private async rowToRecordAsync(row: DeviceRow): Promise<DeviceRecord> {
    const isAvailable = await pathExists(row.root_path)
    if (!isAvailable) {
      this.invalidateDeviceVersionsCache(row.id)
      return this.rowToRecord(row, false, { ...EMPTY_DEVICE_VERSIONS })
    }
    const versions = await this.deviceVersionsAsync(row)
    return this.rowToRecord(row, true, versions)
  }

  // Folders (libraries) this device is configured to sync from. Empty list means
  // "every library" — see pcLibraryTracks / planSync.
  private deviceLibraryIds(deviceId: string): number[] {
    return getDatabase()
      .prepare<[string], { folder_id: number }>(
        `SELECT folder_id FROM device_libraries WHERE device_id = ? ORDER BY folder_id`,
      )
      .all(deviceId)
      .map(r => r.folder_id)
  }

  /** Snapshot the exact per-device sync key before a duplicate track leaves the
   * catalog. New devices linked later are intentionally absent from this list. */
  async prepareDuplicateDeletionIntents(
    trackId: number,
    acousticDigest: string,
  ): Promise<PreparedDuplicateDeviceIntent[]> {
    const track = getRepos().tracks.getById(trackId)
    if (!track) return []
    const intents: PreparedDuplicateDeviceIntent[] = []
    for (const device of this.listDeviceRows()) {
      const libraryIds = this.deviceLibraryIds(device.id)
      if (libraryIds.length > 0 && !libraryIds.includes(track.folder_id)) continue
      const pcTracks = await this.pcLibraryTracks(libraryIds.length > 0 ? new Set(libraryIds) : undefined)
      const planned = pcTracks.find(item => item.trackId === trackId)
      if (!planned) continue
      intents.push({
        deviceId: device.id,
        syncKey: planned.key,
        relativePath: planned.relativePath,
        expectedFingerprint: encodeDuplicateDeletionFingerprint(planned.fingerprint, acousticDigest),
      })
    }
    return intents
  }

  private pendingDuplicateDeletionRows(deviceId: string): DeviceDuplicateDeletionRow[] {
    return getDatabase().prepare<[string], DeviceDuplicateDeletionRow>(`
      SELECT id, device_id, sync_key, relative_path, expected_fingerprint, status
      FROM device_duplicate_deletions
      WHERE device_id = ? AND status IN ('pending', 'conflict')
      ORDER BY created_at ASC
    `).all(deviceId)
  }

  private updateDuplicateDeletionStatus(
    id: string,
    status: 'pending' | 'applied' | 'conflict',
    at = nowIso(),
  ): void {
    getDatabase().prepare(`
      UPDATE device_duplicate_deletions
      SET status = ?, updated_at = ?, applied_at = CASE WHEN ? = 'applied' THEN ? ELSE NULL END
      WHERE id = ?
    `).run(status, at, status, at, id)
  }

  private async fingerprintDuplicateDeletionTracks(
    intents: readonly DuplicateDeletionIntentLike[],
    deviceTracks: readonly DeviceTrack[],
    additionalKeys: ReadonlySet<string> = new Set(),
  ): Promise<{
    tracks: Array<DeviceTrack & { acousticDigest?: string | null }>
    acousticInventoryComplete: boolean
  }> {
    const selected = duplicateDeletionVerificationTracks(intents, deviceTracks, additionalKeys)
    if (selected.length === 0) {
      return {
        tracks: [...deviceTracks],
        acousticInventoryComplete: deviceTracks.length === 0,
      }
    }
    const selectedKeys = new Set(selected.map(track => track.key))
    const acousticByKey = new Map<string, string | null>()
    let everySelectedTrackVerified = true
    for (const track of deviceTracks) {
      if (!selectedKeys.has(track.key)) continue
      try {
        const fingerprint = await this.duplicateDeviceFingerprintProvider.fingerprint({
          trackId: 0,
          provider: 'local',
          locator: track.absolutePath,
          fileSize: track.fileSize,
          dateModified: track.dateModified,
          etag: null,
        })
        acousticByKey.set(track.key, fingerprintDigest(fingerprint.frames))
      } catch (error) {
        // A missing native library, unreadable volume, or changed file must
        // surface as a review conflict. Never fall back to metadata for delete.
        acousticByKey.set(track.key, null)
        everySelectedTrackVerified = false
        console.warn(
          `[devices] could not verify duplicate cleanup candidate ${track.key}:`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return {
      tracks: deviceTracks.map(track => selectedKeys.has(track.key)
        ? { ...track, acousticDigest: acousticByKey.get(track.key) ?? null }
        : track),
      acousticInventoryComplete: everySelectedTrackVerified && selectedKeys.size === deviceTracks.length,
    }
  }

  private async applyDuplicateDeletionIntents(
    deviceId: string,
    actions: DeviceSyncAction[],
    deviceTracks: DeviceTrack[],
    deviceMusicRoot: string,
    pcTargetPath: string,
  ): Promise<DeviceSyncAction[]> {
    const rows = this.pendingDuplicateDeletionRows(deviceId)
    if (rows.length === 0) return actions
    const intents: DuplicateDeletionIntentLike[] = rows.map(row => ({
      id: row.id,
      syncKey: row.sync_key,
      relativePath: row.relative_path,
      expectedFingerprint: row.expected_fingerprint,
    }))
    const possibleResurrectionKeys = new Set(actions
      .filter(action => action.kind === 'copy_device_to_pc' || action.kind === 'replace_pc')
      .map(action => action.key))
    const verification = await this.fingerprintDuplicateDeletionTracks(
      intents,
      deviceTracks,
      possibleResurrectionKeys,
    )
    const dispositions = reconcileDuplicateDeletionIntents(
      intents,
      verification.tracks,
      { acousticInventoryComplete: false },
    )
    const rowById = new Map(rows.map(row => [row.id, row]))
    const next = [...actions]

    for (const disposition of dispositions) {
      const row = rowById.get(disposition.intent.id)
      if (!row) continue
      const actionKeys = new Set([row.sync_key])
      if (disposition.kind === 'delete' || disposition.kind === 'conflict') {
        for (const device of disposition.relatedDevices) actionKeys.add(device.key)
      }
      for (let index = next.length - 1; index >= 0; index -= 1) {
        if (actionKeys.has(next[index].key)) next.splice(index, 1)
      }
      if (disposition.kind === 'already_absent') {
        this.updateDuplicateDeletionStatus(row.id, 'applied')
        continue
      }
      if (disposition.kind === 'pending_absence') {
        this.updateDuplicateDeletionStatus(row.id, 'pending')
        continue
      }
      if (disposition.kind === 'conflict') {
        this.updateDuplicateDeletionStatus(row.id, 'conflict')
        next.push(this.makeAction(
          'skip_conflict',
          disposition.device.key,
          undefined,
          disposition.device as DeviceTrack,
          'Corrección de duplicado pendiente, pero el archivo del MP3 cambió',
          deviceMusicRoot,
          pcTargetPath,
        ))
        continue
      }
      this.updateDuplicateDeletionStatus(row.id, 'pending')
      next.push(this.makeAction(
        'delete_device',
        disposition.device.key,
        undefined,
        disposition.device as DeviceTrack,
        'Corrección de duplicado',
        deviceMusicRoot,
        pcTargetPath,
      ))
    }
    return next.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
  }

  private async settleDuplicateDeletionIntents(
    deviceId: string,
    deviceTracks: DeviceTrack[],
    at: string,
  ): Promise<void> {
    const rows = this.pendingDuplicateDeletionRows(deviceId)
    if (rows.length === 0) return
    const intents = rows.map(row => ({
      id: row.id,
      syncKey: row.sync_key,
      relativePath: row.relative_path,
      expectedFingerprint: row.expected_fingerprint,
    }))
    const verification = await this.fingerprintDuplicateDeletionTracks(
      intents,
      deviceTracks,
      new Set(deviceTracks.map(track => track.key)),
    )
    const dispositions = reconcileDuplicateDeletionIntents(
      intents,
      verification.tracks,
      { acousticInventoryComplete: verification.acousticInventoryComplete },
    )
    for (const disposition of dispositions) {
      if (disposition.kind === 'already_absent') {
        this.updateDuplicateDeletionStatus(disposition.intent.id, 'applied', at)
      } else if (disposition.kind === 'conflict') {
        this.updateDuplicateDeletionStatus(disposition.intent.id, 'conflict', at)
      }
    }
  }

  private pendingTrackAlbumMoves(deviceId: string): TrackAlbumMoveRow[] {
    return getDatabase()
      .prepare<[string], TrackAlbumMoveRow>(`
        SELECT m.*
        FROM track_album_moves m
        WHERE NOT EXISTS (
          SELECT 1
          FROM track_album_move_device_applies a
          WHERE a.move_id = m.id AND a.device_id = ?
        )
        ORDER BY m.created_at ASC
      `)
      .all(deviceId)
  }

  private markSatisfiedTrackAlbumMoves(deviceId: string, deviceTracks: DeviceTrack[], appliedAt: string): void {
    const pending = this.pendingTrackAlbumMoves(deviceId)
    if (pending.length === 0) return
    const keys = new Set(deviceTracks.map(track => track.key))
    const satisfied = pending.filter(move => !keys.has(move.old_sync_key) && keys.has(move.new_sync_key))
    if (satisfied.length === 0) return

    const db = getDatabase()
    const tx = db.transaction((moves: TrackAlbumMoveRow[]) => {
      const insert = db.prepare(`
        INSERT OR IGNORE INTO track_album_move_device_applies (move_id, device_id, applied_at)
        VALUES (?, ?, ?)
      `)
      for (const move of moves) insert.run(move.id, deviceId, appliedAt)
    })
    tx(satisfied)
  }

  // Replace the device's source-library selection. Stale folder ids (folders that
  // no longer exist) are dropped so the foreign key never rejects the insert.
  private setDeviceLibraries(deviceId: string, folderIds: number[]): void {
    const db = getDatabase()
    const existing = new Set(getRepos().folders.list().map(folder => folder.id))
    const unique = [...new Set(folderIds)].filter(id => Number.isInteger(id) && existing.has(id))
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM device_libraries WHERE device_id = ?`).run(deviceId)
      const insert = db.prepare(
        `INSERT OR IGNORE INTO device_libraries (device_id, folder_id) VALUES (?, ?)`,
      )
      for (const folderId of unique) insert.run(deviceId, folderId)
    })
    tx()
  }

  private listDeviceRows(): DeviceRow[] {
    return getDatabase()
      .prepare<unknown[], DeviceRow>(`
        SELECT * FROM devices ORDER BY last_seen_at DESC, name COLLATE NOCASE ASC
      `)
      .all()
  }

  private getDeviceRow(deviceId: string): DeviceRow | undefined {
    return getDatabase()
      .prepare<[string], DeviceRow>(`SELECT * FROM devices WHERE id = ?`)
      .get(deviceId)
  }

  private getDeviceRowByRoot(rootPath: string): DeviceRow | undefined {
    return getDatabase()
      .prepare<[string], DeviceRow>(`SELECT * FROM devices WHERE root_path = ?`)
      .get(rootPath)
  }

  private async requireDevice(deviceId: string): Promise<DeviceRow> {
    const row = this.getDeviceRow(deviceId)
    if (!row) throw new Error('Device is not connected')
    if (!(await pathExists(row.root_path))) throw new Error('Device is not mounted')
    return this.refreshDeviceRockboxState(row)
  }

  private assertUniqueTrackKeys(tracks: Array<{ key: string; relativePath: string }>, label: string): void {
    const byKey = new Map<string, string>()
    for (const track of tracks) {
      const previous = byKey.get(track.key)
      if (previous && previous !== track.relativePath) {
        throw new Error(`Path collision in ${label}: "${previous}" and "${track.relativePath}" normalize to the same sync key.`)
      }
      byKey.set(track.key, track.relativePath)
    }
  }

  private async assertDeviceIdentity(row: DeviceRow): Promise<void> {
    const device = await readYamlFile<DeviceYaml>(join(row.root_path, APP_STATE_DIR, 'device.yaml'))
    if (!device || device.deviceId !== row.id) {
      throw new Error('The mounted volume is not the device used to create this sync plan.')
    }
  }

  private async assertPlanCapacity(row: DeviceRow, plan: DeviceSyncPlan): Promise<void> {
    const deviceBytes = plan.actions
      .filter(action => action.kind === 'copy_pc_to_device' || action.kind === 'replace_device')
      .reduce((total, action) => total + Math.max(0, action.bytes), 0)
    const pcBytes = plan.actions
      .filter(action => action.kind === 'copy_device_to_pc' || action.kind === 'replace_pc')
      .reduce((total, action) => total + Math.max(0, action.bytes), 0)
    await this.assertFilesystemCapacity(row.root_path, deviceBytes, 'device')
    await this.assertFilesystemCapacity(
      this.registeredLibraryPath(plan.pcTargetPath),
      pcBytes,
      `${COMPUTER.short} destination`,
    )
  }

  private async assertFilesystemCapacity(root: string, bytesToCopy: number, label: string): Promise<void> {
    if (!Number.isFinite(bytesToCopy) || bytesToCopy <= 0) return
    let probe = resolve(root)
    while (!(await pathExists(probe)) && dirname(probe) !== probe) probe = dirname(probe)
    const info = await statfs(probe)
    const freeBytes = Number(info.bavail) * Number(info.bsize)
    if (Number.isFinite(freeBytes) && bytesToCopy > freeBytes) {
      throw new Error(`Not enough free space on ${label}: need ${bytesToCopy} bytes, have ${freeBytes}.`)
    }
  }

  private async refreshDeviceRockboxState(row: DeviceRow): Promise<DeviceRow> {
    if (!(await pathExists(row.root_path))) return row
    const hasRockbox = (await pathExists(join(row.root_path, ROCKBOX_DIR))) ? 1 : 0
    if (row.has_rockbox === hasRockbox) return row

    getDatabase()
      .prepare(`UPDATE devices SET has_rockbox = ? WHERE id = ?`)
      .run(hasRockbox, row.id)
    this.invalidateDeviceVersionsCache(row.id)
    return { ...row, has_rockbox: hasRockbox }
  }

  private upsertDevice(row: DeviceRow): void {
    getDatabase()
      .prepare(`
        INSERT INTO devices (
          id, name, root_path, music_root, sync_mode, sync_base, pc_target_path, artwork_max_edge, has_rockbox,
          track_count, created_at, last_seen_at, last_scan_at, last_sync_at
        ) VALUES (
          @id, @name, @root_path, @music_root, @sync_mode, @sync_base, @pc_target_path, @artwork_max_edge, @has_rockbox,
          @track_count, @created_at, @last_seen_at, @last_scan_at, @last_sync_at
        )
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          root_path = excluded.root_path,
          music_root = excluded.music_root,
          sync_mode = excluded.sync_mode,
          pc_target_path = excluded.pc_target_path,
          artwork_max_edge = excluded.artwork_max_edge,
          has_rockbox = excluded.has_rockbox,
          last_seen_at = excluded.last_seen_at
      `)
      .run(row as unknown as Record<string, unknown>)
  }

  private async machineId(): Promise<string> {
    const target = join(app.getPath('userData'), MACHINE_ID_FILE)
    if (existsSync(target)) {
      const existing = (await readFile(target, 'utf8')).trim()
      if (existing) return existing
    }
    const id = randomUUID()
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, id, 'utf8')
    return id
  }

  private defaultPcTargetPath(deviceName: string): string {
    return join(app.getPath('music'), 'Crate Device Imports', sanitizeFolderName(deviceName))
  }

  private resolveDeviceMusicRoot(rootPath: string, musicRoot: string): string {
    const root = musicRoot === '.' ? rootPath : fromPosix(rootPath, musicRoot)
    const resolved = resolve(root)
    assertInside(resolve(rootPath), resolved)
    return resolved
  }

  private async ensureDeviceMusicRoot(rootPath: string, musicRoot: string): Promise<string> {
    const resolved = this.resolveDeviceMusicRoot(rootPath, musicRoot)
    await mkdir(resolved, { recursive: true })
    return resolved
  }

  private deviceMusicRoot(row: DeviceRow): string {
    return this.resolveDeviceMusicRoot(row.root_path, row.music_root)
  }

  private async scanDeviceRow(
    row: DeviceRow,
    sendProgress: boolean,
    options?: {
      changedSinceMs?: number
      reusableMetadataByKey?: ReadonlyMap<string, DeviceScanTrackMetadata>
    },
  ): Promise<ScanInternalResult> {
    const musicRoot = this.deviceMusicRoot(row)
    const request: DeviceScanRequestIdentity = {
      musicRoot,
      changedSinceMs: typeof options?.changedSinceMs === 'number' && Number.isFinite(options.changedSinceMs)
        ? options.changedSinceMs
        : null,
    }
    const existing = this.activeDeviceScans.get(row.id)
    if (existing) {
      if (canJoinActiveDeviceScan(existing.request, request)) {
        if (sendProgress) {
          existing.progress = true
          if (existing.lastProgress) {
            this.emitDeviceScanProgress(existing.lastProgress, true)
          }
        }
        return existing.promise
      }
      // Different roots/baselines and full-after-incremental requests are not
      // interchangeable. Serialize them, then give the caller a fresh pass.
      try {
        await existing.promise
      } catch {
        // The incompatible caller still gets its own fresh attempt below.
      }
      return this.scanDeviceRow(row, sendProgress, options)
    }

    const active: ActiveDeviceScan = {
      promise: null as unknown as Promise<ScanInternalResult>,
      progress: sendProgress,
      lastProgress: null,
      request,
    }
    const emitProgress = (event: DeviceScanProgressEvent, force: boolean) => {
      active.lastProgress = event
      if (active.progress) this.emitDeviceScanProgress(event, force)
    }
    active.promise = scanDeviceAudioTree({
      deviceId: row.id,
      root: musicRoot,
      concurrency: DEVICE_SCAN_METADATA_CONCURRENCY,
      changedSince: options?.changedSinceMs,
      reusableMetadataByKey: options?.reusableMetadataByKey,
      readMetadata: file => readTrackMetadata(file, { artwork: false }),
      emitProgress,
    }).finally(() => {
      const current = this.activeDeviceScans.get(row.id)
      if (current === active) this.activeDeviceScans.delete(row.id)
    })
    this.activeDeviceScans.set(row.id, active)
    return active.promise
  }

  private async collectAudioFiles(deviceId: string, root: string, sendProgress: boolean): Promise<string[]> {
    return collectDeviceAudioFiles({
      deviceId,
      root,
      emitProgress: sendProgress
        ? (event, force) => this.emitDeviceScanProgress(event, force)
        : undefined,
    })
  }

  private emitDeviceScanProgress(event: DeviceScanProgressEvent, force: boolean): void {
    this.throttledBroadcast('devices:scan:progress', force, event)
  }

  private async pcLibraryTracks(folderIds?: Set<number>): Promise<PcTrack[]> {
    const repos = getRepos()
    const allFolders = repos.folders.list().filter(folder => folder.role === 'library')
    // Scope to the device's selected libraries; empty/undefined = every library.
    const folders =
      folderIds && folderIds.size > 0
        ? allFolders.filter(folder => folderIds.has(folder.id))
        : allFolders
    const locked = folders.find(folder => isLibraryLocationMigrationLocked(folder.id))
    if (locked) throw new Error(`La biblioteca “${locked.name}” está pausada por una migración activa.`)
    const folderById = new Map(folders.map(folder => [folder.id, folder]))
    const dbTracks =
      folderIds && folderIds.size > 0
        ? folders.flatMap(folder => repos.tracks.getByFolder(folder.id))
        : repos.tracks.getAll()
    const rawRelCounts = new Map<string, number>()

    for (const track of dbTracks) {
      const folder = folderById.get(track.folder_id)
      if (!folder) continue
      const rawRel = this.sourceRelativePathFor(track, folder.path, folder.name)
      const key = keyForRelativePath(rawRel)
      rawRelCounts.set(key, (rawRelCounts.get(key) ?? 0) + 1)
    }

    const usedKeys = new Set<string>()
    const tracks: PcTrack[] = []
    for (const track of dbTracks) {
      const folder = folderById.get(track.folder_id)
      if (!folder) continue
      const sourceRelativePath = this.sourceRelativePathFor(track, folder.path, folder.name)
      const rawKey = keyForRelativePath(sourceRelativePath)
      let relativePath = sourceRelativePath
      if ((rawRelCounts.get(rawKey) ?? 0) > 1) {
        const folderPrefix = sanitizeFolderName(folder.name || basename(folder.path) || `folder-${folder.id}`)
        relativePath = `${folderPrefix}/${sourceRelativePath}`
      }
      let key = keyForRelativePath(relativePath)
      if (usedKeys.has(key)) {
        relativePath = `folder-${folder.id}/${sourceRelativePath}`
        key = keyForRelativePath(relativePath)
      }
      usedKeys.add(key)

      const pcTrack = this.dbTrackToPcTrack(track, folder.id, folder.name, folder.path, sourceRelativePath, relativePath, key)
      tracks.push(pcTrack)
    }

    return tracks.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  }

  private sourceRelativePathFor(track: DbTrack, folderPath: string, folderName: string): string {
    if (track.provider === 'onedrive') {
      return cloudDeviceRelativePath({
        remotePath: track.remote_path,
        filename: track.filename,
        folderName,
      })
    }
    return toPosixRelative(folderPath, track.path)
  }

  private dbTrackToPcTrack(
    track: DbTrack,
    folderId: number,
    folderName: string,
    folderPath: string,
    sourceRelativePath: string,
    relativePath: string,
    key: string,
  ): PcTrack {
    const out: PcTrack = {
      key,
      relativePath,
      trackId: track.id,
      absolutePath: track.path,
      title: track.title,
      artist: track.artist,
      album: track.album,
      albumArtist: track.album_artist,
      duration: track.duration,
      format: track.format,
      fileSize: track.file_size,
      dateModified: track.date_modified,
      fingerprint: '',
      folderId,
      folderName,
      folderPath,
      sourceRelativePath,
    }
    out.fingerprint = trackFingerprint(out)
    return out
  }

  private async readLibraryState(row: DeviceRow): Promise<LibraryStateYaml | null> {
    return readYamlFile<LibraryStateYaml>(join(row.root_path, APP_STATE_DIR, 'library-state.yaml'))
  }

  private buildActions(args: {
    mode: DeviceSyncMode
    pcTracks: PcTrack[]
    deviceTracks: DeviceTrack[]
    baseline: LibraryStateYaml | null
    deviceMusicRoot: string
    pcTargetPath: string
    fullSync: boolean
    changedPcTrackKeys: Set<string>
    changedDeviceTrackKeys: Set<string>
  }): DeviceSyncAction[] {
    const pcByKey = new Map(args.pcTracks.map(track => [track.key, track]))
    const deviceByKey = new Map(args.deviceTracks.map(track => [track.key, track]))
    const basePc = args.baseline?.pc.tracks ?? {}
    const baseDevice = args.baseline?.device.tracks ?? {}
    const keys = new Set([...pcByKey.keys(), ...deviceByKey.keys(), ...Object.keys(basePc), ...Object.keys(baseDevice)])
    const actions: DeviceSyncAction[] = []

    const push = (kind: DeviceSyncActionKind, key: string, pc: PcTrack | undefined, device: DeviceTrack | undefined, reason: string) => {
      actions.push(this.makeAction(kind, key, pc, device, reason, args.deviceMusicRoot, args.pcTargetPath))
    }

    for (const key of [...keys].sort()) {
      const pc = pcByKey.get(key)
      const device = deviceByKey.get(key)
      const pcBase = basePc[key]
      const deviceBase = baseDevice[key]
      const changedOnTrackedSide = args.changedPcTrackKeys.has(key) || args.changedDeviceTrackKeys.has(key)
      const unchangedSinceBaseline =
        pc &&
        device &&
        pcBase &&
        deviceBase &&
        pc.fingerprint === pcBase.fingerprint &&
        device.fingerprint === deviceBase.fingerprint

      if (!args.fullSync && unchangedSinceBaseline && !changedOnTrackedSide) continue

      if (args.mode === 'pc_to_device') {
        if (pc && !device) push('copy_pc_to_device', key, pc, device, 'Missing on device')
        else if (pc && device && pc.fingerprint !== device.fingerprint) push('replace_device', key, pc, device, `${COMPUTER.short} version differs`)
        else if (!pc && device) push('delete_device', key, pc, device, `Not present in ${COMPUTER.library}`)
        continue
      }

      if (args.mode === 'device_to_pc') {
        if (device && !pc) push('copy_device_to_pc', key, pc, device, `Missing on ${COMPUTER.short}`)
        else if (device && pc && pc.fingerprint !== device.fingerprint) push('replace_pc', key, pc, device, 'Device version differs')
        else if (!device && pc) push('delete_pc', key, pc, device, 'Not present on device')
        continue
      }

      if (pc && !device) {
        if (deviceBase && pcBase && pc.fingerprint === pcBase.fingerprint) {
          push('delete_pc', key, pc, device, 'Deleted from device since last sync')
        } else if (deviceBase && pcBase) {
          push('skip_conflict', key, pc, device, `Device deleted it, ${COMPUTER.short} changed it`)
        } else {
          push('copy_pc_to_device', key, pc, device, `New on ${COMPUTER.short}`)
        }
        continue
      }

      if (device && !pc) {
        if (pcBase && deviceBase && device.fingerprint === deviceBase.fingerprint) {
          push('delete_device', key, pc, device, `Deleted from ${COMPUTER.short} since last sync`)
        } else if (pcBase && deviceBase) {
          push('skip_conflict', key, pc, device, `${COMPUTER.short} deleted it, device changed it`)
        } else {
          push('copy_device_to_pc', key, pc, device, 'New on device')
        }
        continue
      }

      if (!pc || !device || pc.fingerprint === device.fingerprint) continue

      const pcChanged = !pcBase || pcBase.fingerprint !== pc.fingerprint
      const deviceChanged = !deviceBase || deviceBase.fingerprint !== device.fingerprint
      if (pcChanged && !deviceChanged) push('replace_device', key, pc, device, `Changed on ${COMPUTER.short}`)
      else if (deviceChanged && !pcChanged) push('replace_pc', key, pc, device, 'Changed on device')
      else push('skip_conflict', key, pc, device, 'Changed on both sides')
    }

    return actions
  }

  private makeAction(
    kind: DeviceSyncActionKind,
    key: string,
    pc: PcTrack | undefined,
    device: DeviceTrack | undefined,
    reason: string,
    deviceMusicRoot: string,
    pcTargetPath: string,
  ): DeviceSyncAction {
    const detailTrack =
      kind === 'copy_device_to_pc' || kind === 'replace_pc' || kind === 'delete_device'
        ? device ?? pc
        : pc ?? device
    const relativePath = detailTrack?.relativePath ?? pc?.relativePath ?? device?.relativePath ?? key
    const sourcePath =
      kind === 'copy_pc_to_device' || kind === 'replace_device' || kind === 'delete_pc'
        ? pc?.absolutePath ?? null
        : kind === 'skip_conflict'
          ? pc?.absolutePath ?? device?.absolutePath ?? null
          : device?.absolutePath ?? null
    const destinationPath =
      kind === 'copy_pc_to_device'
        ? fromPosix(deviceMusicRoot, pc?.relativePath ?? relativePath)
        : kind === 'replace_device'
          ? device?.absolutePath ?? fromPosix(deviceMusicRoot, pc?.relativePath ?? relativePath)
          : kind === 'copy_device_to_pc'
            ? fromPosix(pcTargetPath, device?.relativePath ?? relativePath)
            : kind === 'replace_pc'
              ? pc?.absolutePath ?? fromPosix(pcTargetPath, device?.relativePath ?? relativePath)
          : null

    return {
      id: randomUUID(),
      kind,
      key,
      relativePath,
      title: detailTrack?.title ?? relativePath,
      artist: detailTrack?.artist ?? '',
      album: detailTrack?.album ?? '',
      pcPath: pc?.absolutePath ?? null,
      pcRelativePath: pc?.relativePath ?? null,
      pcBytes: pc?.fileSize ?? null,
      pcFingerprint: pc?.fingerprint ?? null,
      devicePath: device?.absolutePath ?? null,
      deviceRelativePath: device?.relativePath ?? null,
      deviceBytes: device?.fileSize ?? null,
      deviceFingerprint: device?.fingerprint ?? null,
      sourcePath,
      destinationPath,
      bytes: kind === 'delete_device' || kind === 'delete_pc' || kind === 'skip_conflict'
        ? 0
        : detailTrack?.fileSize ?? 0,
      reason,
    }
  }

  private resolvePlanAction(
    action: DeviceSyncAction,
    kind: DeviceSyncActionKind,
    deviceMusicRoot: string,
    pcTargetPath: string,
  ): DeviceSyncAction {
    if (kind === 'skip_conflict') return action
    const allowedKinds: DeviceSyncActionKind[] =
      action.pcPath && action.devicePath
        ? ['replace_device', 'replace_pc']
        : action.pcPath
          ? ['copy_pc_to_device', 'delete_pc']
          : action.devicePath
            ? ['copy_device_to_pc', 'delete_device']
            : []
    if (!allowedKinds.includes(kind)) {
      throw new Error(`Invalid resolution ${kind} for ${action.relativePath}`)
    }

    const pcRelativePath = action.pcRelativePath ?? action.relativePath
    const deviceRelativePath = action.deviceRelativePath ?? action.relativePath
    const pcDestination = action.pcPath ?? fromPosix(pcTargetPath, deviceRelativePath)
    const deviceDestination = action.devicePath ?? fromPosix(deviceMusicRoot, pcRelativePath)
    const sourcePath =
      kind === 'copy_pc_to_device' || kind === 'replace_device' || kind === 'delete_pc'
        ? action.pcPath
        : action.devicePath
    const destinationPath =
      kind === 'copy_pc_to_device'
        ? deviceDestination
        : kind === 'replace_device'
          ? deviceDestination
          : kind === 'copy_device_to_pc'
            ? pcDestination
            : kind === 'replace_pc'
              ? pcDestination
              : null
    const relativePath =
      kind === 'copy_pc_to_device' || kind === 'replace_device' || kind === 'delete_pc'
        ? pcRelativePath
        : deviceRelativePath
    const bytes =
      kind === 'copy_pc_to_device' || kind === 'replace_device'
        ? action.pcBytes ?? action.bytes
        : kind === 'copy_device_to_pc' || kind === 'replace_pc'
          ? action.deviceBytes ?? action.bytes
          : 0

    if ((kind === 'copy_pc_to_device' || kind === 'replace_device' || kind === 'delete_pc') && !action.pcPath) {
      throw new Error(`Cannot resolve ${kind}: ${COMPUTER.short} file is missing`)
    }
    if ((kind === 'copy_device_to_pc' || kind === 'replace_pc' || kind === 'delete_device') && !action.devicePath) {
      throw new Error(`Cannot resolve ${kind}: device file is missing`)
    }

    return {
      ...action,
      id: action.id,
      kind,
      relativePath,
      sourcePath,
      destinationPath,
      bytes,
      reason: `${action.reason} · user selected ${kind}`,
    }
  }

  private async applyAction(
    action: DeviceSyncAction,
    ctx: {
      deviceRoot: string
      deviceMusicRoot: string
      pcTargetPath: string
      runId: string
      affectedPcFolderIds: Set<number>
      artworkMaxEdge: number
      trash: DeviceTrashBatch
    },
  ): Promise<ApplyActionResult> {
    switch (action.kind) {
      case 'copy_pc_to_device':
      case 'replace_device':
        if (!action.sourcePath || !action.destinationPath) throw new Error('Invalid copy action')
        await this.assertPcSourceAllowed(action.sourcePath)
        await assertNoSymlinkTraversal(ctx.deviceMusicRoot, action.destinationPath)
        await this.revalidatePlannedFile(action.sourcePath, action.pcFingerprint, action.pcBytes, `${COMPUTER.short} source`)
        if (action.kind === 'replace_device' && action.devicePath) {
          await this.revalidatePlannedFile(action.devicePath, action.deviceFingerprint, action.deviceBytes, 'device destination')
        }
        {
          return this.copyPcTrackToDevice(action, ctx.artworkMaxEdge)
        }
      case 'copy_device_to_pc':
        if (!action.sourcePath || !action.destinationPath) throw new Error('Invalid copy action')
        await assertNoSymlinkTraversal(ctx.deviceMusicRoot, action.sourcePath)
        await assertNoSymlinkTraversal(this.pcAllowedRoot(action.destinationPath, ctx.pcTargetPath), action.destinationPath)
        await this.revalidatePlannedFile(action.sourcePath, action.deviceFingerprint, action.deviceBytes, 'device source')
        await this.copyPreservingMtime(action.sourcePath, action.destinationPath)
        return {}
      case 'replace_pc':
        if (!action.sourcePath || !action.destinationPath) throw new Error('Invalid copy action')
        await assertNoSymlinkTraversal(ctx.deviceMusicRoot, action.sourcePath)
        await assertNoSymlinkTraversal(this.pcAllowedRoot(action.destinationPath, ctx.pcTargetPath), action.destinationPath)
        await this.revalidatePlannedFile(action.sourcePath, action.deviceFingerprint, action.deviceBytes, 'device source')
        if (action.pcPath) {
          await this.revalidatePlannedFile(action.pcPath, action.pcFingerprint, action.pcBytes, `${COMPUTER.short} destination`)
        }
        await this.copyPreservingMtime(action.sourcePath, action.destinationPath)
        return {}
      case 'delete_device':
        if (action.devicePath) {
          await assertNoSymlinkTraversal(ctx.deviceMusicRoot, action.devicePath)
          await this.revalidatePlannedFile(action.devicePath, action.deviceFingerprint, action.deviceBytes, 'device delete target')
        }
        await this.moveDeviceFileToTrash(ctx.deviceMusicRoot, action.relativePath, ctx.trash)
        return {}
      case 'delete_pc':
        if (!action.sourcePath) throw new Error('Invalid delete action')
        await this.assertPcSourceAllowed(action.sourcePath)
        await this.revalidatePlannedFile(action.sourcePath, action.pcFingerprint, action.pcBytes, `${COMPUTER.short} delete target`)
        await this.trashPcFile(action.sourcePath, ctx.affectedPcFolderIds)
        return {}
      case 'skip_conflict':
        return {}
    }
  }

  private async revalidatePlannedFile(
    path: string,
    expectedFingerprint: string | null | undefined,
    expectedBytes: number | null | undefined,
    label: string,
  ): Promise<void> {
    if (!expectedFingerprint) throw new Error(`${label} has no trusted planning fingerprint; create a new sync plan`)
    if (isCloudSourcePath(path)) {
      const track = getRepos().tracks.getByPath(path)
      if (!track || track.provider !== 'onedrive') throw new Error(`${label} cloud track is no longer indexed`)
      const actualFingerprint = trackFingerprint({
        duration: track.duration,
        title: track.title,
        artist: track.artist,
        album: track.album,
        albumArtist: track.album_artist,
        format: track.format,
      })
      if (actualFingerprint !== expectedFingerprint) {
        throw new Error(`${label} changed after planning; create a new sync plan`)
      }
      if (expectedBytes != null && track.file_size !== expectedBytes) {
        throw new Error(`${label} size changed after planning; create a new sync plan`)
      }
      return
    }
    const [metadata, info] = await Promise.all([
      readTrackMetadata(path, { artwork: false }),
      stat(path),
    ])
    const actualFingerprint = trackFingerprint(metadata)
    if (actualFingerprint !== expectedFingerprint) {
      throw new Error(`${label} changed after planning; create a new sync plan`)
    }
    if (expectedBytes != null && info.size !== expectedBytes) {
      throw new Error(`${label} size changed after planning; create a new sync plan`)
    }
  }

  private async copyPcTrackToDevice(
    action: DeviceSyncAction,
    artworkMaxEdge: number,
  ): Promise<ApplyActionResult> {
    if (!action.sourcePath || !action.destinationPath) throw new Error('Invalid copy action')

    if (isCloudSourcePath(action.sourcePath)) {
      return this.withMaterializedCloudSource(action.sourcePath, localPath =>
        this.copyLocalSourceToDevice(localPath, action.destinationPath!, artworkMaxEdge),
      )
    }
    return this.copyLocalSourceToDevice(action.sourcePath, action.destinationPath, artworkMaxEdge)
  }

  private async copyLocalSourceToDevice(
    sourcePath: string,
    destinationPath: string,
    artworkMaxEdge: number,
  ): Promise<ApplyActionResult> {

    // Copiar PC→MP3 aplica siempre el límite de artwork: si la carátula embebida
    // del origen supera el máximo configurado, se copia ya reducida (no hay paso
    // posterior de optimización durante el sync).
    const staged = this.sourceArtworkNeedsLimit(sourcePath, artworkMaxEdge)
      ? await this.stageDeviceCopyWithArtworkLimit(sourcePath, artworkMaxEdge)
      : null
    try {
      await this.copyPreservingMtime(staged?.path ?? sourcePath, destinationPath, sourcePath)
      return { deviceArtwork: staged?.outcome ?? { optimized: false, bytesSaved: 0 } }
    } finally {
      await staged?.cleanup()
    }
  }

  private async withMaterializedCloudSource<T>(
    sourcePath: string,
    run: (localPath: string) => Promise<T>,
  ): Promise<T> {
    const track = getRepos().tracks.getByPath(sourcePath)
    if (!track) throw new Error(`Cloud source not found in library: ${sourcePath}`)
    const client = getOneDriveClient()
    const cloud = await resolveCloudLoadOptions(track, client)
    if (!cloud) throw new Error(`Track is not backed by OneDrive: ${sourcePath}`)

    return withCloudSourceTempFile({
      sizeBytes: cloud.cloudSizeBytes,
      filename: track.filename,
      dateModified: track.date_modified,
      downloadChunks: () => client.downloadChunks({
        driveId: cloud.cloudRef.driveId,
        itemId: cloud.cloudRef.itemId,
        sizeBytes: cloud.cloudSizeBytes,
      }),
    }, run)
  }

  private sourceArtworkNeedsLimit(sourcePath: string, artworkMaxEdge: number): boolean {
    try {
      return hasArtworkOverLimit(probeEmbeddedArtwork(sourcePath), clampDeviceArtworkEdge(artworkMaxEdge))
    } catch {
      return true
    }
  }

  private async stageDeviceCopyWithArtworkLimit(sourcePath: string, artworkMaxEdge: number): Promise<StagedDeviceCopy> {
    const tempDir = await mkdtemp(join(tmpdir(), 'crate-device-artwork-'))
    const tempPath = join(tempDir, basename(sourcePath))
    try {
      await copyFile(sourcePath, tempPath)
      const outcome = await this.optimizeArtworkFile(tempPath, artworkMaxEdge)
      return {
        path: tempPath,
        outcome,
        cleanup: () => rm(tempDir, { recursive: true, force: true }),
      }
    } catch (err) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
  }

  private async optimizeArtworkFile(
    filePath: string,
    artworkMaxEdge: number,
  ): Promise<DeviceCopyArtworkOutcome> {
    const effectiveMaxEdge = clampDeviceArtworkEdge(artworkMaxEdge)
    const result = optimizeEmbeddedArtwork(filePath, effectiveMaxEdge)
    if (result.optimizedPictures === 0) {
      return { optimized: false, bytesSaved: 0 }
    }
    const optimizedStat = await stat(filePath)
    if (optimizedStat.size === 0) {
      throw new Error('Artwork optimization produced an empty file')
    }
    assertOptimizedArtworkWithinLimit(probeEmbeddedArtwork(filePath), effectiveMaxEdge)
    return { optimized: true, bytesSaved: result.bytesSaved }
  }

  private async copyPreservingMtime(source: string, destination: string, mtimeSource = source): Promise<void> {
    const destinationDir = dirname(destination)
    const tempPath = join(destinationDir, `.${basename(destination)}.crate-copy-${randomUUID()}.tmp`)
    const backupPath = `${destination}.crate-replaced-${randomUUID()}`
    let backedUp = false
    await mkdir(destinationDir, { recursive: true })
    try {
      await copyFile(source, tempPath, fsConstants.COPYFILE_EXCL)
      const [sourceInfo, tempInfo] = await Promise.all([stat(source), stat(tempPath)])
      if (sourceInfo.size !== tempInfo.size) throw new Error('Copied file size does not match source')
      const sourceStat = await stat(mtimeSource)
      await utimes(tempPath, sourceStat.atime, sourceStat.mtime)
      if (existsSync(destination)) {
        await rename(destination, backupPath)
        backedUp = true
      }
      await rename(tempPath, destination)
      if (backedUp) {
        await rm(backupPath, { force: true }).catch(err => {
          console.warn(`[devices] could not remove replaced backup ${backupPath}:`, (err as Error).message)
        })
      }
    } catch (err) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      if (backedUp && !existsSync(destination)) {
        await rename(backupPath, destination).catch(() => undefined)
      }
      throw err
    }
  }

  private pcAllowedRoot(destinationPath: string, pcTargetPath: string): string {
    if (isCloudSourcePath(destinationPath)) {
      throw new Error(`Refusing to use a OneDrive identity as a ${COMPUTER.short} filesystem destination`)
    }
    const registeredTarget = this.registeredLibraryPath(pcTargetPath)
    const destination = resolve(destinationPath)
    if (isInside(registeredTarget, destination)) return registeredTarget
    const folders = getRepos().folders.list()
    const folder = folders.find(item =>
      item.provider === 'local' && item.role === 'library' && isInside(resolve(item.path), destination),
    )
    if (folder) return resolve(folder.path)
    throw new Error(`Refusing to write outside the configured ${COMPUTER.short} library: ${destinationPath}`)
  }

  private registeredLibraryPath(path: string): string {
    return requireRegisteredLocalLibraryPath(path, getRepos().folders.listAll())
  }

  private async assertPcSourceAllowed(sourcePath: string): Promise<DbTrack> {
    const repos = getRepos()
    if (isCloudSourcePath(sourcePath)) {
      const track = repos.tracks.getByPath(sourcePath)
      if (!track || track.provider !== 'onedrive') throw new Error(`Refusing unregistered cloud source: ${sourcePath}`)
      const folder = repos.folders.getById(track.folder_id)
      if (!folder || folder.provider !== 'onedrive' || folder.role !== 'library') {
        throw new Error(`Cloud source library no longer exists: ${sourcePath}`)
      }
      return track
    }
    const source = resolve(sourcePath)
    const track = repos.tracks.getByPath(source)
    if (!track || track.provider !== 'local') throw new Error(`Refusing unregistered ${COMPUTER.short} source: ${sourcePath}`)
    const folder = repos.folders.getById(track.folder_id)
    if (!folder || folder.provider !== 'local' || folder.role !== 'library') {
      throw new Error(`${COMPUTER.short} source library no longer exists: ${sourcePath}`)
    }
    await assertNoSymlinkTraversal(folder.path, source)
    return track
  }

  private async moveDeviceFileToTrash(deviceMusicRoot: string, relPath: string, trash: DeviceTrashBatch): Promise<void> {
    const source = fromPosix(deviceMusicRoot, relPath)
    await assertNoSymlinkTraversal(deviceMusicRoot, source)
    const trashRoot = trash.dir
    await mkdir(trashRoot, { recursive: true })
    const destination = trash.destinationFor(relPath)
    await assertNoSymlinkTraversal(trashRoot, destination)
    if (existsSync(source)) {
      await mkdir(dirname(destination), { recursive: true })
      await rename(source, destination)
      await trash.record(relPath, 'sync-delete')
    }

    const sourceSidecar = sidecarPathFor(source)
    if (!existsSync(sourceSidecar)) return
    const destinationSidecar = sidecarPathFor(destination)
    await assertNoSymlinkTraversal(deviceMusicRoot, sourceSidecar)
    await assertNoSymlinkTraversal(trashRoot, destinationSidecar)
    try {
      await mkdir(dirname(destinationSidecar), { recursive: true })
      await rename(sourceSidecar, destinationSidecar)
      await trash.record(toPosixRelative(deviceMusicRoot, sourceSidecar), 'sync-delete')
    } catch (err) {
      console.warn(`[devices] could not move lyrics sidecar to trash for ${relPath}:`, (err as Error).message)
    }
  }

  private deviceTrashRoot(deviceRoot: string): string {
    return join(deviceRoot, APP_STATE_DIR, 'trash')
  }

  // Device folders are removed into the device trash (recoverable for the
  // retention period); only OS junk is deleted outright.
  private deviceFolderRemover(deviceMusicRoot: string, trash: DeviceTrashBatch): FolderRemover {
    return async (dir, contents) => {
      await assertNoSymlinkTraversal(deviceMusicRoot, dir)
      for (const rel of folderRecoverableFiles(contents)) {
        const source = join(dir, ...rel.split('/'))
        await trash.moveInto(source, toPosixRelative(deviceMusicRoot, source), 'folder-cleanup')
      }
      await removeJunkAndEmptyDirectories(dir, contents)
    }
  }

  // Runs after the action loop (not per action) so a folder that loses one
  // track and receives another in the same sync is never removed. Uses every
  // completed delete of the journal, so a resumed sync cleans up too.
  private async cleanupFoldersAfterSyncDeletes(
    row: DeviceRow,
    journal: SyncJournalYaml,
    deviceMusicRoot: string,
    trash: DeviceTrashBatch,
  ): Promise<void> {
    const completed = journal.actions.filter(step => step.status === 'completed')
    const deviceDirs = completed
      .filter(step => step.kind === 'delete_device')
      .map(step => dirname(fromPosix(deviceMusicRoot, step.relativePath)))
    if (deviceDirs.length > 0) {
      try {
        const result = await pruneEmptyFolders({
          root: deviceMusicRoot,
          startDirs: deviceDirs,
          playableExtensions: DEVICE_AUDIO_EXTENSIONS,
          removeFolder: this.deviceFolderRemover(deviceMusicRoot, trash),
          onError: (dir, err) => console.warn(`[devices] could not remove empty folder ${dir}:`, errorMessage(err)),
        })
        await getFolderCleanupService().report({
          scope: 'device',
          origin: 'device-sync',
          root: deviceMusicRoot,
          rootLabel: row.name,
          folderId: null,
          deviceId: row.id,
          result,
        })
      } catch (err) {
        console.warn('[devices] empty folder cleanup failed on device:', errorMessage(err))
      }
    }

    const pcPathsByRoot = new Map<string, string[]>()
    for (const step of completed) {
      if (step.kind !== 'delete_pc' || !step.sourcePath || isCloudSourcePath(step.sourcePath)) continue
      const path = resolve(step.sourcePath)
      const folder = getRepos().folders.list().find(item =>
        item.provider === 'local' && item.role === 'library' && isInside(resolve(item.path), path),
      )
      if (!folder) continue
      const root = resolve(folder.path)
      pcPathsByRoot.set(root, [...(pcPathsByRoot.get(root) ?? []), path])
    }
    for (const [rootPath, deletedPaths] of pcPathsByRoot) {
      await getFolderCleanupService().cleanupLocalAfterDeletion({ rootPath, deletedPaths, origin: 'device-sync' })
    }
  }

  // Permanently deletes device trash batches older than the retention period.
  // Runs at the start of every sync, before the capacity check, so the freed
  // space counts. Never blocks the sync.
  private async purgeExpiredTrash(row: DeviceRow): Promise<void> {
    try {
      const lookupRun = getDatabase().prepare(
        'SELECT COALESCE(finished_at, started_at) AS at FROM device_sync_runs WHERE id = ?',
      )
      const result = await purgeExpiredDeviceTrash({
        trashRoot: this.deviceTrashRoot(row.root_path),
        batchTimestamp: batchId => (lookupRun.get(batchId) as { at: string | null } | undefined)?.at ?? null,
      })
      if (result.purgedBatches.length === 0) return
      console.info(
        `[devices] purged ${result.purgedBatches.length} trash batches (${result.files} files) from ${row.name}`,
      )
      getFolderCleanupService().emitDeviceTrashPurged({
        deviceId: row.id,
        deviceName: row.name,
        files: result.files,
        bytes: result.bytes,
        retentionDays: DEVICE_TRASH_RETENTION_DAYS,
      })
    } catch (err) {
      console.warn(`[devices] could not purge the device trash of ${row.name}:`, errorMessage(err))
    }
  }

  /** Deletes the device folders of a confirmed cleanup proposal. */
  async confirmFolderCleanup(proposal: FolderCleanupProposal): Promise<ConfirmFolderRemovalResult & { root: string }> {
    const deviceId = proposal.deviceId
    if (!deviceId) throw new Error('La consulta no pertenece a un dispositivo.')
    if (!this.getDeviceRow(deviceId)) throw new Error(`El dispositivo ${proposal.rootLabel} ya no está vinculado.`)
    return this.withDeviceMutation(deviceId, 'folder-cleanup', async () => {
      const row = this.getDeviceRow(deviceId)
      if (!row || !(await pathExists(row.root_path))) {
        throw new Error(`Conectá ${proposal.rootLabel} para borrar estas carpetas.`)
      }
      await this.assertDeviceIdentity(row)
      await this.assertPortableStateWritable(row)
      const deviceMusicRoot = this.deviceMusicRoot(row)
      const trash = new DeviceTrashBatch(this.deviceTrashRoot(row.root_path), `cleanup-${Date.now()}-${randomUUID().slice(0, 8)}`)
      try {
        const outcome = await confirmFolderRemoval({
          root: deviceMusicRoot,
          relativePaths: proposal.folders.map(item => item.relativePath),
          playableExtensions: DEVICE_AUDIO_EXTENSIONS,
          removeFolder: this.deviceFolderRemover(deviceMusicRoot, trash),
          onError: (dir, err) => console.warn(`[devices] could not remove empty folder ${dir}:`, errorMessage(err)),
        })
        return { ...outcome, root: deviceMusicRoot }
      } finally {
        await trash.flush().catch(err => {
          console.warn('[devices] could not write the device trash log:', errorMessage(err))
        })
      }
    })
  }

  private async trashPcFile(sourcePath: string, affectedFolderIds: Set<number>): Promise<void> {
    const repos = getRepos()
    const track = await this.assertPcSourceAllowed(sourcePath)
    if (track.provider === 'onedrive') {
      throw new Error('Deleting OneDrive source tracks from a device sync is not supported')
    }
    const safeSource = resolve(track.path)
    await shell.trashItem(safeSource)
    const sidecarPath = sidecarPathFor(safeSource)
    if (existsSync(sidecarPath)) {
      await shell.trashItem(sidecarPath).catch(err => {
        console.warn(`[devices] could not trash lyrics sidecar for ${sourcePath}:`, (err as Error).message)
      })
    }
    repos.tracks.deleteByPath(safeSource)
    affectedFolderIds.add(track.folder_id)
  }

  private async importPcTarget(pcTargetPath: string): Promise<void> {
    const target = this.registeredLibraryPath(pcTargetPath)
    await mkdir(target, { recursive: true })
    const repos = getRepos()
    const folder = repos.folders.getByPath(target)
    if (!folder || folder.provider !== 'local' || folder.role !== 'library') {
      throw new Error(`${COMPUTER.short} destination is no longer a registered local library`)
    }
    getFolderWatcher().start(folder.id, folder.path)
    await getImportService().scan(folder.id, folder.path)
  }

  private async writeSuccessfulState(
    row: DeviceRow,
    plan: DeviceSyncPlan,
    result: DeviceSyncApplyResult,
  ): Promise<void> {
    const freshRow = this.getDeviceRow(row.id) ?? row
    try {
      await access(freshRow.root_path)
    } catch {
      const message = 'El dispositivo se desconectó antes de poder escribir el estado de sincronización.'
      this.setPortableState(row.id, false, message)
      await this.publishVolumeSnapshot(true)
      throw new Error(message)
    }
    const machineId = await this.machineId()
    const libraryIds = this.deviceLibraryIds(row.id)
    const [pcTracks, deviceScan, previousState] = await Promise.all([
      this.pcLibraryTracks(libraryIds.length > 0 ? new Set(libraryIds) : undefined),
      this.scanDeviceRow(freshRow, false),
      this.readLibraryState(freshRow),
    ])
    const completedAt = result.completedAt
    // Merge the post-sync reality with the previous baseline instead of blindly
    // overwriting it. Tracks whose change is still pending (a deselected,
    // skipped, or unresolved action) keep their previous entry so the next sync
    // re-proposes the change rather than reverting it — e.g. a track deleted on
    // the PC must not be copied back from the device on the following sync.
    const merged = mergeLibraryStateBaseline({
      currentPc: snapshotFromTracks(pcTracks),
      currentDevice: snapshotFromTracks(deviceScan.tracks),
      previousPc: previousState?.pc.tracks ?? {},
      previousDevice: previousState?.device.tracks ?? {},
    })
    const state: LibraryStateYaml = {
      version: DEVICE_STATE_VERSION,
      updatedAt: completedAt,
      machineId,
      pc: {
        trackCount: Object.keys(merged.pc).length,
        tracks: merged.pc,
      },
      device: {
        trackCount: Object.keys(merged.device).length,
        tracks: merged.device,
      },
    }
    const stateDir = join(row.root_path, APP_STATE_DIR)
    const existingDevice = await readYamlFile<DeviceYaml>(join(stateDir, 'device.yaml'))
    const linkedMachineIds = new Set(existingDevice?.linkedMachineIds ?? [])
    linkedMachineIds.add(machineId)
    try {
      await writeYamlFile(join(stateDir, 'device.yaml'), {
        version: existingDevice?.version ?? DEVICE_STATE_VERSION,
        appName: existingDevice?.appName ?? 'Crate',
        deviceId: row.id,
        name: freshRow.name,
        musicRoot: freshRow.music_root,
        defaultSyncMode: plan.mode,
        artworkMaxEdge: clampDeviceArtworkEdge(freshRow.artwork_max_edge),
        linkedMachineIds: [...linkedMachineIds],
        createdAt: existingDevice?.createdAt ?? row.created_at,
        updatedAt: completedAt,
      } satisfies DeviceYaml)
      await writeYamlFile(join(stateDir, 'library-state.yaml'), state)
      this.markSatisfiedTrackAlbumMoves(row.id, deviceScan.tracks, completedAt)
      await this.settleDuplicateDeletionIntents(row.id, deviceScan.tracks, completedAt)
      await writeYamlFile(join(stateDir, 'sync-runs', `${completedAt.replace(/[:.]/g, '-')}-${plan.id}.yaml`), {
        version: DEVICE_STATE_VERSION,
        plan,
        result,
      })

      const machinePath = join(stateDir, 'machines', `${machineId}.yaml`)
      const machine = await readYamlFile<MachineYaml>(machinePath)
      if (machine) {
        machine.lastSyncAt = completedAt
        machine.lastSeenAt = completedAt
        machine.pcTargetPath = plan.pcTargetPath
        machine.syncMode = plan.mode
        machine.syncBase = validateSyncBase(freshRow.sync_base)
        await writeYamlFile(machinePath, machine)
      }
      this.invalidateDeviceVersionsCache(row.id)
      this.setPortableState(row.id, true, null)
    } catch (err) {
      const wrapped = this.syncPortableWriteError(err)
      this.setPortableState(row.id, false, wrapped.message)
      await this.publishVolumeSnapshot(true)
      throw wrapped
    }

    getDatabase()
      .prepare(`
        UPDATE devices
        SET sync_mode = ?, pc_target_path = ?, track_count = ?, last_scan_at = ?, last_sync_at = ?, last_seen_at = ?
        WHERE id = ?
      `)
      .run(plan.mode, plan.pcTargetPath, deviceScan.tracks.length, completedAt, completedAt, completedAt, row.id)
  }

  private upsertSyncRun(runId: string, plan: DeviceSyncPlan, startedAt: string): void {
    getDatabase()
      .prepare(`
        INSERT INTO device_sync_runs (id, device_id, mode, started_at, status, plan_json)
        VALUES (?, ?, ?, ?, 'running', ?)
        ON CONFLICT(id) DO UPDATE SET
          status = 'running',
          finished_at = NULL,
          plan_json = excluded.plan_json,
          result_json = NULL
      `)
      .run(runId, plan.deviceId, plan.mode, startedAt, JSON.stringify(plan))
  }

  private finishSyncRun(runId: string, status: 'success' | 'failed', finishedAt: string, result: DeviceSyncApplyResult): void {
    getDatabase()
      .prepare(`
        UPDATE device_sync_runs SET status = ?, finished_at = ?, result_json = ? WHERE id = ?
      `)
      .run(status, finishedAt, JSON.stringify(result), runId)
  }

  private broadcastSyncProgress(
    plan: DeviceSyncPlan,
    phase: DeviceSyncPhase,
    completed: number,
    total: number,
    currentPath?: string,
    current?: { title?: string; kind?: DeviceSyncActionKind },
    forceProgress = false,
  ): void {
    const force = forceProgress || phase === 'complete' || phase === 'writing_state' || phase === 'refreshing'
    this.throttle.emit('devices:sync:progress', force, {
      deviceId: plan.deviceId,
      planId: plan.id,
      phase,
      completed,
      total,
      currentPath,
      currentTitle: current?.title,
      currentKind: current?.kind,
    })
  }

  private throttle: ThrottledBroadcaster = createThrottledBroadcaster()

  private throttledBroadcast(channel: string, force: boolean, payload: unknown, minMs = 80): void {
    this.throttle.emit(channel, force, payload, minMs)
  }
}

let instance: DeviceSyncService | null = null
export function getDeviceSyncService(): DeviceSyncService {
  if (!instance) instance = new DeviceSyncService()
  return instance
}
