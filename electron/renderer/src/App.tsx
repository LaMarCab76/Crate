import { type CSSProperties, type PointerEvent as ReactPointerEvent, type UIEvent as ReactUIEvent, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Album, Artist, Playlist } from '@shared/types/library'
import { Sidebar } from './components/Sidebar'
import { Toolbar } from './components/Toolbar'
import { Icon, type IconName } from './components/Icon'
import { PlayerPane } from './components/PlayerPane'
import { PlayerBottomBar } from './components/PlayerBottomBar'
import { LyricsSidePane } from './components/LyricsSidePane'
import { UpNextToast } from './components/UpNextToast'
import { LyricsCandidates } from './components/LyricsCandidates'
import { ActivityCenter } from './components/ActivityCenter'
import type { DeviceConnectTarget } from './components/DeviceConnectModal'
import { useTrackActions } from './components/MediaActions'
import { LibraryView } from './views/LibraryView'
import { AlbumsView } from './views/AlbumsView'
import { AlbumView } from './views/AlbumView'
import { ArtistsView } from './views/ArtistsView'
import { ArtistView } from './views/ArtistView'
import { PlaylistView } from './views/PlaylistView'
import { SearchView } from './views/SearchView'
import type { PlaybackSubTab, SettingsMainTab } from './views/SettingsView'
import { GenresView } from './views/GenresView'
import type { DeviceDashboardTab } from './views/DevicesView'
import type { DeviceSyncTab } from './views/DeviceSyncView'
import type { DeviceLibrarySection } from './views/DeviceLibraryView'
import { useTweaks, useListPrefsStore } from './stores/settingsStore'
import { useComparisonStore } from './stores/comparisonStore'
import { useMetadataFixIntent, useNavIntentStore } from './stores/navIntentStore'
import { useAlbumByUiId, useFavoriteTracks, useLibraryStore } from './stores/libraryStore'
import { usePlaybackStore } from './stores/playbackStore'
import { useDeviceStore } from './stores/deviceStore'
import { useLibraryLocationsStore } from './stores/libraryLocationsStore'
import { useMigrationStore } from './stores/migrationStore'
import {
  isActiveActivityStatus,
  useActivityCenterStore,
  type ActivityActionId,
  type ActivityItem,
} from './stores/activityCenterStore'
import { installAutoHideScrollbars } from './utils/autoHideScrollbars'
import { extractDominantColor, extractPalette } from './utils/colorExtract'
import { vivify } from './utils/colorAdjust'
import { initializeInterfaceStore, useInterfaceStore } from './interfaces/interfaceStore'
import { InterfaceBoundary } from './runtime/InterfaceBoundary'
import { useInterfaceBridge } from './runtime/interfaceBridge'
import { panelLayout } from './runtime/panelLayout'
import { resolveRoute, viewRoute, type View } from './runtime/navigation'
import './styles/classic.css'
import './runtime/interfaceHost.css'

const loadClassicPlayerBar = () => import('./components/ClassicPlayerBar')
const ClassicPlayerBar = lazy(() => loadClassicPlayerBar().then(m => ({ default: m.ClassicPlayerBar })))
const NowPlayingFull = lazy(() => import('./components/NowPlayingFull').then(m => ({ default: m.NowPlayingFull })))
const DeviceConnectModal = lazy(() => import('./components/DeviceConnectModal').then(m => ({ default: m.DeviceConnectModal })))
const LibrarySetupWizard = lazy(() => import('./components/LibrarySetupWizard').then(m => ({ default: m.LibrarySetupWizard })))
const DeclarativeInterface = lazy(() => import('./interfaces/DeclarativeInterface').then(m => ({ default: m.DeclarativeInterface })))
const SettingsView = lazy(() => import('./views/SettingsView').then(m => ({ default: m.SettingsView })))
const ImportView = lazy(() => import('./views/ImportView').then(m => ({ default: m.ImportView })))
const DevicesView = lazy(() => import('./views/DevicesView').then(m => ({ default: m.DevicesView })))
const DeviceSyncView = lazy(() => import('./views/DeviceSyncView').then(m => ({ default: m.DeviceSyncView })))
const DeviceLibraryView = lazy(() => import('./views/DeviceLibraryView').then(m => ({ default: m.DeviceLibraryView })))
const MetadataFixView = lazy(() => import('./views/MetadataFixView').then(m => ({ default: m.MetadataFixView })))
const DuplicateReviewView = lazy(() => import('./views/DuplicateReviewView').then(m => ({ default: m.DuplicateReviewView })))
const ComparisonView = lazy(() => import('./views/ComparisonView').then(m => ({ default: m.ComparisonView })))

export type { View } from './runtime/navigation'

const SIDEBAR_WIDTH_STORAGE_KEY = 'crate.layout.sidebarWidth.v1'
const PLAYER_PANE_OPEN_STORAGE_KEY = 'crate.layout.playerPaneOpen.v1'
// Matches the floating player card's slide-out transition (globals.css) so the
// card finishes leaving before it unmounts.
const PLAYER_PANE_EXIT_MS = 460
// Matches the bottom island's drop-out transition (globals.css) so it finishes
// animating before it unmounts. Kept in sync with PLAYER_PANE_EXIT_MS so the
// card↔island swap feels coordinated.
const PB_PLAYER_EXIT_MS = 460
const LYRICS_SIDE_PANE_EXIT_MS = 340

// Floating glass shell geometry. App publishes it as CSS vars on .window (see
// the "Liquid Glass shell" rules in globals.css) so every floating surface —
// content, toolbar, island, popovers — clears the sidebar and the right dock.
const SIDEBAR_CONTENT_GAP = 4   // sidebar card → content
// The right dock is pinned to the window's right edge like the sidebar to the
// left one; its cards sit flush against each other.
const DOCK_CONTENT_GAP = 4      // dock → content
const PLAYER_CARD_WIDTH = 340
// Quiet period after the last window 'resize' event before layout transitions
// come back.
const WINDOW_RESIZE_SETTLE_MS = 160
// The toolbar switches to its compact (titled) look past this scroll offset.
const CONTENT_SCROLLED_THRESHOLD = 60

const SIDEBAR_WIDTH_DEFAULT = 248
const SIDEBAR_WIDTH_MIN = 180
const SIDEBAR_WIDTH_MAX = 420

const LYRICS_SIDE_WIDTH_STORAGE_KEY = 'crate.layout.lyricsSideWidth.v1'
const LYRICS_SIDE_WIDTH_DEFAULT = 380
const LYRICS_SIDE_WIDTH_MIN = 300
const LYRICS_SIDE_WIDTH_MAX = 620

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function loadPersistedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    if (typeof window === 'undefined') return fallback
    const raw = window.localStorage.getItem(key)
    if (!raw) return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    return clamp(parsed, min, max)
  } catch {
    return fallback
  }
}

function loadPersistedBool(key: string, fallback: boolean): boolean {
  try {
    if (typeof window === 'undefined') return fallback
    const raw = window.localStorage.getItem(key)
    if (raw === 'true') return true
    if (raw === 'false') return false
    return fallback
  } catch {
    return fallback
  }
}

type DeviceSectionKey = 'dashboard' | 'sync' | DeviceLibrarySection
type DeviceNavbarSubTab<Key extends string> = { key: Key; label: string; icon: IconName }

function DeviceNavbarSubTabs<Key extends string>({
  tabs,
  active,
  ariaLabel,
  onChange,
  variant = 'secondary',
  idPrefix,
}: {
  tabs: Array<DeviceNavbarSubTab<Key>>
  active: Key
  ariaLabel: string
  onChange: (tab: Key) => void
  variant?: 'primary' | 'secondary'
  idPrefix?: string
}) {
  return (
    <nav
      className={variant === 'secondary' ? 'device-section-tabs device-section-subtabs' : 'device-section-tabs'}
      role="tablist"
      aria-label={ariaLabel}
    >
      {tabs.map((tab, index) => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          id={idPrefix ? `${idPrefix}-tab-${tab.key}` : undefined}
          aria-controls={idPrefix ? `${idPrefix}-panel` : undefined}
          aria-selected={active === tab.key}
          tabIndex={active === tab.key ? 0 : -1}
          data-device-subtab={tab.key}
          className={`device-section-tab ${active === tab.key ? 'active' : ''}`}
          onClick={() => onChange(tab.key)}
          onKeyDown={event => {
            let nextIndex: number | null = null
            if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
            else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
            else if (event.key === 'Home') nextIndex = 0
            else if (event.key === 'End') nextIndex = tabs.length - 1
            if (nextIndex == null) return
            event.preventDefault()
            const tablist = event.currentTarget.parentElement
            onChange(tabs[nextIndex].key)
            window.requestAnimationFrame(() => {
              tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus()
            })
          }}
        >
          <Icon name={tab.icon} size={variant === 'secondary' ? 13 : 14} />
          {tab.label}
        </button>
      ))}
    </nav>
  )
}

// Section tabs rendered as the primary segmented row at the top of the content
// whenever a device view is open. Mirrors the device's sidebar sub-items so the
// active section is switchable without going back to the sidebar.
function DeviceSectionTabs({
  deviceId,
  section,
  onNavigate,
}: {
  deviceId: string
  section: DeviceSectionKey
  onNavigate: (v: View) => void
}) {
  const devices = useDeviceStore(s => s.devices)
  const device = devices.find(item => item.id === deviceId) ?? null
  const tabs: Array<{ key: DeviceSectionKey; label: string; icon: IconName; badge?: number }> = [
    { key: 'dashboard', label: 'Resumen', icon: 'device' },
    { key: 'sync', label: 'Sync', icon: 'sync' },
    { key: 'library', label: 'Biblioteca', icon: 'album', badge: device?.trackCount || undefined },
    { key: 'playlists', label: 'Playlists', icon: 'queue' },
  ]
  if (device?.hasRockbox) {
    tabs.push({ key: 'rockboxThemes', label: 'Rockbox Themes', icon: 'sparkle' })
  }
  return (
    <nav className="device-section-tabs" aria-label="Secciones del dispositivo">
      {tabs.map(tab => (
        <button
          key={tab.key}
          type="button"
          className={`device-section-tab ${section === tab.key ? 'active' : ''}`}
          aria-current={section === tab.key ? 'page' : undefined}
          onClick={() => onNavigate({ kind: 'device', deviceId, section: tab.key })}
        >
          <Icon name={tab.icon} size={14} />
          {tab.label}
          {tab.badge != null && <span className="device-tab-badge">{tab.badge.toLocaleString()}</span>}
        </button>
      ))}
    </nav>
  )
}

const DEVICE_DASHBOARD_SUBTABS: Array<DeviceNavbarSubTab<DeviceDashboardTab>> = [
  { key: 'overview', label: 'Resumen', icon: 'device' },
  { key: 'activity', label: 'Actividad', icon: 'recent' },
]

const DEVICE_SYNC_SUBTABS: Array<DeviceNavbarSubTab<DeviceSyncTab>> = [
  { key: 'sync', label: 'Sincronización', icon: 'sync' },
  { key: 'optimize', label: 'Optimizar', icon: 'sparkle' },
  { key: 'config', label: 'Configuración', icon: 'sliders' },
  { key: 'advanced', label: 'Avanzado', icon: 'activity' },
]

const SETTINGS_TABS: Array<DeviceNavbarSubTab<SettingsMainTab>> = [
  { key: 'apariencia', label: 'Apariencia', icon: 'moon' },
  { key: 'reproduccion', label: 'Reproducción', icon: 'play' },
  { key: 'bibliotecas', label: 'Bibliotecas', icon: 'folder' },
  { key: 'actualizaciones', label: 'Actualizaciones', icon: 'sync' },
]

const SETTINGS_PLAYBACK_SUBTABS: Array<DeviceNavbarSubTab<PlaybackSubTab>> = [
  { key: 'general', label: 'Reproducción', icon: 'play' },
  { key: 'eq', label: 'Eq', icon: 'sliders' },
  { key: 'letras', label: 'Letras', icon: 'lyrics' },
]

function SettingsSectionTabs({
  active,
  onChange,
}: {
  active: SettingsMainTab
  onChange: (tab: SettingsMainTab) => void
}) {
  return (
    <nav className="device-section-tabs settings-section-tabs" role="tablist" aria-label="Secciones de preferencias">
      {SETTINGS_TABS.map(tab => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          aria-selected={active === tab.key}
          className={`device-section-tab ${active === tab.key ? 'active' : ''}`}
          onClick={() => onChange(tab.key)}
        >
          <Icon name={tab.icon} size={14} />
          {tab.label}
        </button>
      ))}
    </nav>
  )
}

type QueryableViewKind = 'library' | 'albums' | 'artists' | 'genres' | 'playlist' | 'favoriteTracks'

function queryKindForView(view: View): QueryableViewKind | null {
  switch (view.kind) {
    case 'library': return 'library'
    case 'albums': return 'albums'
    case 'artists': return 'artists'
    case 'genres': return 'genres'
    case 'playlist': return 'playlist'
    case 'favoriteTracks': return 'favoriteTracks'
    default: return null
  }
}

function AppToolbar({
  view,
  history,
  idx,
  onBack,
  onForward,
  onNavigate,
  searchQuery,
  onSearchQueryChange,
  searchScope,
  onSearchScopeChange,
  sidebarOpen,
  onToggleSidebar,
  playerPaneOpen,
  canTogglePlayerPane,
  onTogglePlayerPane,
  contentScrolled,
}: {
  view: View
  history: View[]
  idx: number
  onBack: () => void
  onForward: () => void
  onNavigate: (v: View) => void
  searchQuery: string
  onSearchQueryChange: (query: string) => void
  searchScope: 'global' | 'view'
  onSearchScopeChange: (s: 'global' | 'view') => void
  sidebarOpen: boolean
  onToggleSidebar: () => void
  playerPaneOpen: boolean
  canTogglePlayerPane: boolean
  onTogglePlayerPane: () => void
  contentScrolled: boolean
}) {
  const currentViewQueryKind = queryKindForView(view)
  const comparing = view.kind === 'comparison'
  const comparisonQuery = useComparisonStore(s => comparing ? s.query : '')
  const viewQueryable = currentViewQueryKind !== null || comparing
  const viewQuery = useListPrefsStore(s => (currentViewQueryKind ? (s.listPrefs[currentViewQueryKind].query ?? '') : ''))
  const rawSetListPrefs = useListPrefsStore(s => s.setListPrefs)
  const setViewQuery = (q: string) => {
    if (comparing) useComparisonStore.getState().setQuery(q)
    if (currentViewQueryKind) rawSetListPrefs(currentViewQueryKind, { query: q })
  }

  const activityOpen = useActivityCenterStore(s => s.open)
  const toggleActivityPanel = useActivityCenterStore(s => s.togglePanel)
  const activityActiveCount = useActivityCenterStore(s => {
    let count = 0
    for (const item of s.items) if (isActiveActivityStatus(item.status)) count += 1
    return count
  })
  const activityUnreadCount = useActivityCenterStore(s => {
    let count = 0
    for (const item of s.items) if (!item.read) count += 1
    return count
  })

  return (
    <Toolbar
      view={view}
      history={history}
      idx={idx}
      onBack={onBack}
      onForward={onForward}
      onNavigate={onNavigate}
      searchQuery={searchQuery}
      onSearchQueryChange={onSearchQueryChange}
      searchScope={searchScope}
      onSearchScopeChange={scope => {
        if (comparing && scope === 'global') useComparisonStore.getState().setQuery('')
        onSearchScopeChange(scope)
      }}
      viewQuery={comparing ? comparisonQuery : viewQuery}
      onViewQueryChange={setViewQuery}
      viewQueryable={viewQueryable}
      sidebarOpen={sidebarOpen}
      onToggleSidebar={onToggleSidebar}
      playerPaneOpen={playerPaneOpen}
      canTogglePlayerPane={canTogglePlayerPane}
      onTogglePlayerPane={onTogglePlayerPane}
      activityOpen={activityOpen}
      activityActiveCount={activityActiveCount}
      activityUnreadCount={activityUnreadCount}
      onToggleActivityCenter={toggleActivityPanel}
      contentScrolled={contentScrolled}
    />
  )
}

function OpenActivityCenter({
  onAction,
}: {
  onAction: (actionId: ActivityActionId, item: ActivityItem) => void
}) {
  const activityItems = useActivityCenterStore(s => s.items)
  const activityOpen = useActivityCenterStore(s => s.open)
  const activityPinned = useActivityCenterStore(s => s.pinned)
  const activityFullscreen = useActivityCenterStore(s => s.fullscreen)
  const closeActivityPanel = useActivityCenterStore(s => s.closePanel)
  const setActivityPinned = useActivityCenterStore(s => s.setPinned)
  const setActivityFullscreen = useActivityCenterStore(s => s.setFullscreen)
  const markActivityRead = useActivityCenterStore(s => s.markAllRead)
  const clearResolvedActivity = useActivityCenterStore(s => s.clearResolved)

  return (
    <ActivityCenter
      open={activityOpen}
      pinned={activityPinned}
      fullscreen={activityFullscreen}
      items={activityItems}
      onClose={closeActivityPanel}
      onTogglePinned={() => setActivityPinned(!activityPinned)}
      onToggleFullscreen={() => setActivityFullscreen(!activityFullscreen)}
      onMarkAllRead={markActivityRead}
      onClearResolved={clearResolvedActivity}
      onAction={onAction}
    />
  )
}

function AppActivityCenter({
  onAction,
}: {
  onAction: (actionId: ActivityActionId, item: ActivityItem) => void
}) {
  const activityOpen = useActivityCenterStore(s => s.open)
  if (!activityOpen) return null
  return <OpenActivityCenter onAction={onAction} />
}

export default function App() {
  const [tweak, setTweak] = useTweaks()
  // App is the persistent runtime. Only its presentation changes; audio, queue,
  // jobs, navigation and host dialogs stay above the selected interface.
  const interfaceSelection = useInterfaceStore(s => s.selection)
  const interfacePackage = useInterfaceStore(s => s.activePackage)
  const customSelected = !['crate-glass', 'crate-classic'].includes(interfaceSelection.activeId)
  const interfaceBase = interfaceSelection.activeId === 'crate-classic' ? 'classic' : interfacePackage?.manifest.base ?? 'glass'
  const [hostRouteVisible, setHostRouteVisible] = useState(false)
  const [interfaceNotice, setInterfaceNotice] = useState<string | null>(null)
  useEffect(() => initializeInterfaceStore(), [])
  useEffect(() => { setHostRouteVisible(false); setExpanded(false) }, [interfaceSelection.activeId, interfaceSelection.activeRevision])
  useEffect(() => {
    void window.api?.interfaces?.setChrome(interfaceBase).catch(() => {})
    if (interfaceBase === 'classic') void loadClassicPlayerBar()
  }, [interfaceBase])
  const [history, setHistory] = useState<View[]>([{ kind: 'library' }])
  const [idx, setIdx] = useState(0)
  const [expanded, setExpanded] = useState(false)
  // Active sub-tabs rendered as the section nav's secondary row. Lifted here so
  // the shell owns them; reset per device below.
  const [dashboardTab, setDashboardTab] = useState<DeviceDashboardTab>('overview')
  const [syncTab, setSyncTab] = useState<DeviceSyncTab>('sync')
  const [settingsTab, setSettingsTab] = useState<SettingsMainTab>('apariencia')
  const [settingsPlaybackTab, setSettingsPlaybackTab] = useState<PlaybackSubTab>('general')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchScope, setSearchScope] = useState<'global' | 'view'>('view')
  const [sidebarPreferredOpen, setSidebarOpen] = useState(true)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [playerPaneOpen, setPlayerPaneOpen] = useState(() =>
    loadPersistedBool(PLAYER_PANE_OPEN_STORAGE_KEY, true)
  )
  const [lyricsSidePaneOpen, setLyricsSidePaneOpen] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    loadPersistedWidth(SIDEBAR_WIDTH_STORAGE_KEY, SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX)
  )
  const [isResizingSidebar, setIsResizingSidebar] = useState(false)
  const sidebarWidthRef = useRef(sidebarWidth)
  const [lyricsSideWidth, setLyricsSideWidth] = useState(() =>
    loadPersistedWidth(LYRICS_SIDE_WIDTH_STORAGE_KEY, LYRICS_SIDE_WIDTH_DEFAULT, LYRICS_SIDE_WIDTH_MIN, LYRICS_SIDE_WIDTH_MAX)
  )
  const [isResizingLyricsSide, setIsResizingLyricsSide] = useState(false)
  const lyricsSideWidthRef = useRef(lyricsSideWidth)
  const [isResizingWindow, setIsResizingWindow] = useState(false)
  const contentRef = useRef<HTMLDivElement>(null)
  const windowRef = useRef<HTMLDivElement>(null)
  const layoutProfileRef = useRef('crate-glass')
  const profileKey = (key: string, id = layoutProfileRef.current) => id === 'crate-glass' ? key : `${key}.${id}`
  useEffect(() => {
    const nextId = interfaceSelection.activeId
    if (layoutProfileRef.current === nextId) return
    try {
      window.localStorage.setItem(profileKey(SIDEBAR_WIDTH_STORAGE_KEY), String(sidebarWidth))
      window.localStorage.setItem(profileKey(LYRICS_SIDE_WIDTH_STORAGE_KEY), String(lyricsSideWidth))
      window.localStorage.setItem(profileKey(PLAYER_PANE_OPEN_STORAGE_KEY), String(playerPaneOpen))
    } catch { /* storage can be unavailable without affecting playback */ }
    layoutProfileRef.current = nextId
    setSidebarWidth(loadPersistedWidth(profileKey(SIDEBAR_WIDTH_STORAGE_KEY), nextId === 'crate-classic' ? 240 : SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX))
    setLyricsSideWidth(loadPersistedWidth(profileKey(LYRICS_SIDE_WIDTH_STORAGE_KEY), LYRICS_SIDE_WIDTH_DEFAULT, LYRICS_SIDE_WIDTH_MIN, LYRICS_SIDE_WIDTH_MAX))
    setPlayerPaneOpen(loadPersistedBool(profileKey(PLAYER_PANE_OPEN_STORAGE_KEY), true))
  }, [interfaceSelection.activeId])
  const scrollPositionsRef = useRef(new Map<number, number>())
  const [contentScrolled, setContentScrolled] = useState(false)
  const contentScrolledRef = useRef(false)
  const view = history[idx]
  // Default device sub-tabs back to their primary views whenever the open device
  // changes.
  const deviceViewId = view.kind === 'device' ? view.deviceId : null
  useEffect(() => {
    setDashboardTab('overview')
    setSyncTab('sync')
  }, [deviceViewId])
  const viewAlbum = view.kind === 'album' ? view.album : null
  const viewAlbumId = viewAlbum?.id
  const viewAlbumTrackCount = viewAlbum?.tracks.length ?? 0
  const viewAlbumFallbackTint = viewAlbum?.palette[1] ?? null
  const viewAlbumArtworkPath = viewAlbum?.artworkPath ?? null

  const refresh = useLibraryStore(s => s.refresh)
  const loaded = useLibraryStore(s => s.loaded)
  const addFolder = useLibraryStore(s => s.addFolder)
  const libraryLocations = useLibraryLocationsStore(s => s.locations)
  const locationsInitialized = useLibraryLocationsStore(s => s.initialized)
  const locationsError = useLibraryLocationsStore(s => s.error)
  const loadLibraryLocations = useLibraryLocationsStore(s => s.load)
  const loadMigrations = useMigrationStore(s => s.load)
  const subscribeMigrations = useMigrationStore(s => s.subscribe)
  const loadPendingDeviceJournals = useDeviceStore(s => s.loadPendingJournals)
  const refreshDeviceVolumes = useDeviceStore(s => s.refreshVolumes)
  const loadDevices = useDeviceStore(s => s.load)
  const refreshUnknownVolume = useDeviceStore(s => s.refreshUnknownVolume)
  const ignoreVolume = useDeviceStore(s => s.ignoreVolume)
  const selectedDeviceId = useDeviceStore(s => s.selectedDeviceId)
  const nowTrack = usePlaybackStore(s => s.currentTrack)
  const playbackStatus = usePlaybackStore(s => s.status)
  const nowAlbum = useAlbumByUiId(nowTrack?.albumId)
  const viewedAlbum = useAlbumByUiId(viewAlbumId)
  const favoriteTracks = useFavoriteTracks()
  // The island's track menu and dialogs live here, outside the dock: saving,
  // moving or trashing the playing track stops playback, which unmounts the
  // dock while the dialog is still working.
  const islandTrackActions = useTrackActions()
  const duplicateReviewOpen = view.kind === 'duplicates'
  const canShowPlayerPane = nowTrack != null && !expanded && !duplicateReviewOpen
  const panels = panelLayout({ width: viewportWidth, sidebarWidth, sidebarOpen: sidebarPreferredOpen, playerOpen: playerPaneOpen && canShowPlayerPane, lyricsOpen: lyricsSidePaneOpen && canShowPlayerPane, lyricsWidth: lyricsSideWidth })
  const sidebarOpen = panels.sidebarOpen
  const effectiveLyricsWidth = panels.lyricsWidth
  const isPlayerPaneOpen = panels.playerOpen
  const showLyricsSidePane = lyricsSidePaneOpen && canShowPlayerPane
  const showBottomPlayer = !isPlayerPaneOpen && canShowPlayerPane
  const [playerPaneVisible, setPlayerPaneVisible] = useState(() => isPlayerPaneOpen)
  const [lyricsSidePaneVisible, setLyricsSidePaneVisible] = useState(false)
  const [lyricsSidePaneClosing, setLyricsSidePaneClosing] = useState(false)
  const [bottomPlayerVisible, setBottomPlayerVisible] = useState(false)
  const [bottomPlayerClosing, setBottomPlayerClosing] = useState(false)
  const [bottomPlayerEntering, setBottomPlayerEntering] = useState(false) // crecimiento (lateral → horizontal) en curso
  const [bottomPlayerPriming, setBottomPlayerPriming] = useState(false)   // primer frame del crecimiento: arranca colapsado
  const isBottomPlayerClosing = bottomPlayerVisible && !showBottomPlayer
  const [playingTint, setPlayingTint] = useState<string | null>(null)
  // The artwork's dominant color as extracted, before vivify: the window
  // backdrop uses it so the background matches the album itself.
  const [playingWash, setPlayingWash] = useState<string | null>(null)
  const [playingPalette, setPlayingPalette] = useState<string[] | null>(null)
  const [albumTint, setAlbumTint] = useState<string | null>(null)
  const [albumWash, setAlbumWash] = useState<string | null>(null)
  const [albumPalette, setAlbumPalette] = useState<string[] | null>(null)
  const [connectTarget, setConnectTarget] = useState<DeviceConnectTarget | null>(null)
  const [setupWizardOpen, setSetupWizardOpen] = useState(false)
  const setupDecisionMadeRef = useRef(false)
  const playingArtworkPath = nowAlbum?.artworkPath ?? nowTrack?.artworkPath ?? null
  const isPlaying = playbackStatus === 'playing'
  // The color the player chrome (--np-tint) is currently showing: dominant
  // artwork color in 'artwork' mode, the assigned preset/custom color otherwise.
  // Surfaces that lack their own artwork can borrow this so the app accent stays
  // coherent with what's playing instead of jumping to a synthetic hue.
  const playerCurrentTint = useMemo(() => (
    tweak.playerTintSource === 'artwork' ? playingTint
    : (tweak.playerTintSource === 'preset' || tweak.playerTintSource === 'custom') ? tweak.playerTintColor
    : null
  ), [tweak.playerTintSource, tweak.playerTintColor, playingTint])

  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth
  }, [sidebarWidth])

  useEffect(() => {
    lyricsSideWidthRef.current = lyricsSideWidth
  }, [lyricsSideWidth])

  // On a narrow window the sidebar gives way to the toolbar pill (--sb-w in
  // globals.css depends on the window width), so a window resize can move the
  // content edge. Drop the 420ms layout transitions while the window is being
  // resized so nothing trails behind the sidebar.
  useEffect(() => {
    let settleTimer: number | undefined
    let resizeRaf: number | undefined
    let resizing = false
    const onResize = () => {
      if (!resizing) {
        resizing = true
        setIsResizingWindow(true)
      }
      if (resizeRaf === undefined) {
        resizeRaf = window.requestAnimationFrame(() => {
          resizeRaf = undefined
          setViewportWidth(window.innerWidth)
        })
      }
      window.clearTimeout(settleTimer)
      settleTimer = window.setTimeout(() => {
        resizing = false
        setIsResizingWindow(false)
      }, WINDOW_RESIZE_SETTLE_MS)
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.clearTimeout(settleTimer)
      if (resizeRaf !== undefined) window.cancelAnimationFrame(resizeRaf)
    }
  }, [])

  useEffect(() => {
    try {
      window.localStorage.setItem(profileKey(PLAYER_PANE_OPEN_STORAGE_KEY), String(playerPaneOpen))
    } catch { /* ignore */ }
  }, [playerPaneOpen])

  useEffect(() => {
    if (showBottomPlayer) {
      if (!bottomPlayerVisible) {
        // Montaje fresco (lateral → horizontal): animar el crecimiento.
        setBottomPlayerVisible(true)
        setBottomPlayerEntering(true)
        setBottomPlayerPriming(true)
      }
      // Reabrir durante el cierre: revierte el colapso sin re-disparar el crecimiento.
      setBottomPlayerClosing(false)
      return
    }

    if (!bottomPlayerVisible) return

    setBottomPlayerClosing(true)
    const timeout = window.setTimeout(() => {
      setBottomPlayerVisible(false)
      setBottomPlayerClosing(false)
    }, PB_PLAYER_EXIT_MS)

    return () => window.clearTimeout(timeout)
  }, [showBottomPlayer, bottomPlayerVisible])

  // Quita 'priming' tras pintar el frame colapsado (doble rAF) → dispara la
  // transición 0fr → 1fr y el fade/slide de entrada de la barra.
  useEffect(() => {
    if (!bottomPlayerPriming) return
    const inner = { id: 0 }
    const outer = requestAnimationFrame(() => {
      inner.id = requestAnimationFrame(() => setBottomPlayerPriming(false))
    })
    return () => {
      cancelAnimationFrame(outer)
      if (inner.id) cancelAnimationFrame(inner.id)
    }
  }, [bottomPlayerPriming])

  // Limpia 'entering' cuando el crecimiento terminó, devolviendo overflow visible
  // (para que los tiempos del hover de progreso no queden recortados en reposo).
  useEffect(() => {
    if (!bottomPlayerEntering) return
    const timeout = window.setTimeout(() => setBottomPlayerEntering(false), PB_PLAYER_EXIT_MS + 60)
    return () => window.clearTimeout(timeout)
  }, [bottomPlayerEntering])

  useEffect(() => {
    if (isPlayerPaneOpen) {
      setPlayerPaneVisible(true)
      return
    }

    if (!playerPaneVisible) return

    const timeout = window.setTimeout(() => {
      setPlayerPaneVisible(false)
    }, PLAYER_PANE_EXIT_MS)

    return () => window.clearTimeout(timeout)
  }, [isPlayerPaneOpen, playerPaneVisible])

  useEffect(() => {
    if (showLyricsSidePane) {
      setLyricsSidePaneVisible(true)
      setLyricsSidePaneClosing(false)
      return
    }

    if (!lyricsSidePaneVisible) return

    setLyricsSidePaneClosing(true)
    const timeout = window.setTimeout(() => {
      setLyricsSidePaneVisible(false)
      setLyricsSidePaneClosing(false)
    }, LYRICS_SIDE_PANE_EXIT_MS)

    return () => window.clearTimeout(timeout)
  }, [showLyricsSidePane, lyricsSidePaneVisible])

  useEffect(() => {
    if (nowTrack == null && lyricsSidePaneOpen) setLyricsSidePaneOpen(false)
  }, [nowTrack, lyricsSidePaneOpen])

  useEffect(() => {
    if (!duplicateReviewOpen) return
    setExpanded(false)
    setLyricsSidePaneOpen(false)
  }, [duplicateReviewOpen])

  // Kick off the first library load when the renderer is ready.
  useEffect(() => {
    if (!loaded) refresh()
  }, [loaded, refresh])

  useEffect(() => {
    void loadLibraryLocations()
  }, [loadLibraryLocations])

  useEffect(() => {
    void loadMigrations()
    return subscribeMigrations()
  }, [loadMigrations, subscribeMigrations])

  // Decide once from the persisted location list. This avoids flashing the
  // wizard before IPC responds and never interrupts an already configured user.
  useEffect(() => {
    if (setupDecisionMadeRef.current || !locationsInitialized || locationsError) return
    setupDecisionMadeRef.current = true
    if (!libraryLocations.some(location => location.role === 'library')) {
      setSetupWizardOpen(true)
    }
  }, [libraryLocations, locationsError, locationsInitialized])

  useEffect(() => {
    void loadPendingDeviceJournals()
    void loadDevices()
    void refreshDeviceVolumes()
  }, [loadPendingDeviceJournals, loadDevices, refreshDeviceVolumes])

  useEffect(() => installAutoHideScrollbars(), [])

  // The floating toolbar turns into its titled look once the content scrolls
  // under it. Only commits state when the threshold is crossed, not per frame.
  const syncContentScrolled = useCallback((el: HTMLElement) => {
    const scrolled = el.scrollTop > CONTENT_SCROLLED_THRESHOLD
    if (scrolled === contentScrolledRef.current) return
    contentScrolledRef.current = scrolled
    setContentScrolled(scrolled)
  }, [])

  const handleContentScroll = (event: ReactUIEvent<HTMLDivElement>) => {
    syncContentScrolled(event.currentTarget)
  }

  const saveCurrentScroll = () => {
    const el = contentRef.current
    if (!el) return
    scrollPositionsRef.current.set(idx, el.scrollTop)
  }

  const navigate = (v: View, { replace = false }: { replace?: boolean } = {}) => {
    saveCurrentScroll()
    if (customSelected) setHostRouteVisible(true)

    if (replace) {
      const h = [...history]
      h[idx] = v
      scrollPositionsRef.current.set(idx, 0)
      setHistory(h)
      return
    }
    const trimmed = history.slice(0, idx + 1)
    const nextIdx = trimmed.length
    for (const key of scrollPositionsRef.current.keys()) {
      if (key >= nextIdx) scrollPositionsRef.current.delete(key)
    }
    scrollPositionsRef.current.set(nextIdx, 0)
    setHistory([...trimmed, v])
    setIdx(nextIdx)
  }

  const goBack = () => {
    if (idx <= 0) return
    saveCurrentScroll()
    setIdx(idx - 1)
  }

  // Deeply nested triggers (metadata banners, track/album context menus) route to
  // the metadata-fix view by writing an intent here; consume it once and navigate.
  const metadataFixIntent = useMetadataFixIntent()
  const clearMetadataFix = useNavIntentStore(s => s.clearMetadataFix)
  useEffect(() => {
    if (!metadataFixIntent) return
    navigate({
      kind: 'metadataFix',
      trackIds: metadataFixIntent.trackIds,
      title: metadataFixIntent.title,
      missingCount: metadataFixIntent.missingCount,
    })
    clearMetadataFix()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metadataFixIntent])

  const goForward = () => {
    if (idx >= history.length - 1) return
    saveCurrentScroll()
    setIdx(idx + 1)
  }

  const finishActivityNavigation = () => {
    const activity = useActivityCenterStore.getState()
    if (activity.fullscreen) activity.setFullscreen(false)
    if (!activity.pinned) activity.closePanel()
  }

  const openSettingsFromActivity = (tab: SettingsMainTab, playbackTab?: PlaybackSubTab) => {
    setSettingsTab(tab)
    if (playbackTab) setSettingsPlaybackTab(playbackTab)
    navigate({ kind: 'settings' }, { replace: view.kind === 'settings' })
    finishActivityNavigation()
  }

  const activityError = (item: ActivityItem, err: unknown) => {
    useActivityCenterStore.getState().upsert({
      id: item.id,
      category: item.category,
      status: 'error',
      title: item.title,
      detail: err instanceof Error ? err.message : String(err),
      metadata: item.metadata,
      actionIds: item.actionIds,
    })
  }

  const handleActivityAction = async (actionId: ActivityActionId, item: ActivityItem) => {
    const deviceId = typeof item.metadata.deviceId === 'string' ? item.metadata.deviceId : null
    const rootPath = typeof item.metadata.rootPath === 'string' ? item.metadata.rootPath : null
    const volumeName = typeof item.metadata.volumeName === 'string' ? item.metadata.volumeName : undefined

    const currentUnknownVolume = async () => {
      if (!rootPath) throw new Error('No se pudo identificar el volumen de esta actividad.')
      const volume = await refreshUnknownVolume(rootPath)
      if (!volume) {
        useActivityCenterStore.getState().completeActivity(item.id, 'El volumen ya fue clasificado o no está conectado.')
      }
      return volume
    }

    switch (actionId) {
      case 'open-device':
        if (deviceId) {
          navigate({ kind: 'device', deviceId, section: 'dashboard' })
          finishActivityNavigation()
        }
        break
      case 'open-device-sync':
        if (deviceId) {
          navigate({ kind: 'device', deviceId, section: 'sync' })
          finishActivityNavigation()
        }
        break
      case 'open-libraries':
        openSettingsFromActivity('bibliotecas')
        break
      case 'open-lyrics-settings':
        openSettingsFromActivity('reproduccion', 'letras')
        break
      case 'open-import':
        navigate({ kind: 'import' })
        finishActivityNavigation()
        break
      case 'open-updates':
        openSettingsFromActivity('actualizaciones')
        break
      case 'open-comparison':
        navigate({ kind: 'comparison' }, { replace: view.kind === 'comparison' })
        finishActivityNavigation()
        break
      case 'open-duplicates':
        navigate({
          kind: 'duplicates',
          candidateId: typeof item.metadata.candidateId === 'string' ? item.metadata.candidateId : undefined,
        }, { replace: view.kind === 'duplicates' })
        finishActivityNavigation()
        break
      case 'connect-device':
        try {
          const volume = await currentUnknownVolume()
          if (!volume) break
          useActivityCenterStore.getState().setFullscreen(false)
          setConnectTarget({
            token: volume.token,
            displayPath: volume.rootPath,
            name: volumeName ?? volume.name,
            hasCrateState: false,
          })
        } catch (err) {
          activityError(item, err)
        }
        break
      case 'add-library':
        try {
          const volume = await currentUnknownVolume()
          if (!volume) break
          await addFolder(volume.token)
          await refreshDeviceVolumes()
          useActivityCenterStore.getState().completeActivity(item.id, 'Volumen agregado como biblioteca.')
        } catch (err) {
          activityError(item, err)
        }
        break
      case 'ignore-volume':
        try {
          const volume = await currentUnknownVolume()
          if (!volume) break
          await ignoreVolume(volume.token)
          useActivityCenterStore.getState().completeActivity(item.id, 'Volumen ignorado.')
        } catch (err) {
          activityError(item, err)
        }
        break
      // The main process answers both with a folder-cleanup event that updates
      // this activity; only failures (kept retryable) are handled here.
      case 'confirm-folder-cleanup':
      case 'keep-folder-cleanup': {
        const proposalId = item.metadata.folderCleanupId
        if (typeof proposalId !== 'string') break
        try {
          if (actionId === 'confirm-folder-cleanup') await window.api.folderCleanup.confirm(proposalId)
          else await window.api.folderCleanup.dismiss(proposalId)
        } catch (err) {
          activityError(item, err)
        }
        break
      }
    }
  }

  useEffect(() => {
    const el = contentRef.current
    if (!el) return

    const top = scrollPositionsRef.current.get(idx) ?? 0
    const frame = window.requestAnimationFrame(() => {
      el.scrollTo({ top, behavior: 'auto' })
      // A restore that doesn't move (or gets clamped) may not fire a scroll
      // event, so re-sync the toolbar state explicitly.
      syncContentScrolled(el)
    })

    return () => window.cancelAnimationFrame(frame)
  }, [idx, view, syncContentScrolled])

  // Body class management (theme + density + layout).
  useEffect(() => {
    const cls = [
      tweak.dark ? '' : 'theme-light',
      `density-${tweak.density}`,
      `layout-${tweak.layout}`,
      tweak.layout === 'editorial' ? 'editorial' : '',
      tweak.layout === 'dense' ? 'dense' : '',
    ]
      .filter(Boolean)
      .join(' ')
    document.body.className = cls
  }, [tweak])

  // Extract dominant color from the currently playing album's artwork (with
  // track artwork as fallback). Vivified so quiet covers still produce a
  // visibly saturated tint.
  useEffect(() => {
    if (!playingArtworkPath) { setPlayingTint(null); setPlayingWash(null); setPlayingPalette(null); return }
    let cancelled = false
    const src = `crate://artwork/${encodeURIComponent(playingArtworkPath)}`
    void extractDominantColor(src).then(hex => {
      if (cancelled) return
      setPlayingTint(vivify(hex))
      setPlayingWash(hex)
    })
    void extractPalette(src, 3).then(palette => {
      if (!cancelled) setPlayingPalette(palette)
    })
    return () => { cancelled = true }
  }, [playingArtworkPath])

  // Global background tint: when an album is open it follows the album being
  // viewed; otherwise it falls back to the currently playing track. When
  // neither applies the chrome returns to its neutral base.
  useEffect(() => {
    const root = document.documentElement
    const viewedTint = viewAlbum ? (albumTint ?? vivify(viewAlbumFallbackTint)) : null
    // Outside album views (library, Preferences, etc.) the window tint follows
    // the player: whenever a track is loaded it borrows the player's current
    // color (artwork or the assigned preset/custom). Falls back to the playing
    // artwork color for the colorless 'default' mode, then to neutral.
    const next = viewedTint ?? (nowTrack ? playerCurrentTint : null) ?? (isPlaying ? playingTint : null)
    // --gl-t is the Liquid Glass twin of --bg-tint (registered, so it
    // cross-fades); clearing it falls back to the neutral @property default.
    if (next) {
      root.style.setProperty('--bg-tint', next)
      root.style.setProperty('--bg-control-tint', next)
      root.style.setProperty('--gl-t', next)
    } else {
      root.style.removeProperty('--bg-tint')
      root.style.removeProperty('--bg-control-tint')
      root.style.removeProperty('--gl-t')
    }
  }, [viewAlbum, albumTint, viewAlbumFallbackTint, playerCurrentTint, nowTrack, playingTint, isPlaying])

  // Propagate the content-area palette (--bg-pal-0/1/2) to :root. Source
  // priority mirrors --bg-tint (viewed album → playing track), and each var
  // falls back to --bg-tint in CSS, so when this is cleared the surfaces that
  // read it degrade to the single-color look. The same palette drives the glass
  // shell's --gl-p1/2; the window wash (--gl-p0) has its own effect below.
  useEffect(() => {
    const root = document.documentElement
    const palette =
      viewAlbum
        ? (albumPalette ?? viewAlbum.palette.map(c => vivify(c) ?? c))
      : (nowTrack && tweak.playerTintSource === 'artwork' && playingPalette)
        ? playingPalette.map(c => vivify(c) ?? c)
      : playerCurrentTint
        ? [playerCurrentTint, playerCurrentTint, playerCurrentTint]
      : null
    if (palette) {
      const [p0, p1 = p0, p2 = p1] = palette
      root.style.setProperty('--bg-pal-0', p0)
      root.style.setProperty('--bg-pal-1', p1)
      root.style.setProperty('--bg-pal-2', p2)
      root.style.setProperty('--gl-p1', p1)
      root.style.setProperty('--gl-p2', p2)
    } else {
      for (const prop of ['--bg-pal-0', '--bg-pal-1', '--bg-pal-2', '--gl-p1', '--gl-p2']) {
        root.style.removeProperty(prop)
      }
    }
  }, [viewAlbum, albumPalette, nowTrack, tweak.playerTintSource, playingPalette, playerCurrentTint])

  // Window backdrop wash (--gl-p0, behind the sidebar, the content and the
  // dock): the artwork's dominant color as extracted, so the background
  // matches the album instead of the vivified accent tint. Source priority
  // mirrors the palette above.
  useEffect(() => {
    const root = document.documentElement
    const wash =
      viewAlbum ? albumWash
      : (nowTrack && tweak.playerTintSource === 'artwork' && playingWash) ? playingWash
      : playerCurrentTint
    if (wash) root.style.setProperty('--gl-p0', wash)
    else root.style.removeProperty('--gl-p0')
  }, [viewAlbum, albumWash, nowTrack, tweak.playerTintSource, playingWash, playerCurrentTint])

  // Propagate --np-tint to :root so both the player pane and the lyrics side
  // pane share the same artwork-based tint. PlayerPane's own inline style
  // continues to override on that element (same value), while LyricsSidePane
  // picks up this global value since it's a DOM sibling, not a descendant.
  // --gl-nt is its Liquid Glass twin (island, eq bars, now-playing accents).
  useEffect(() => {
    const root = document.documentElement
    if (playerCurrentTint) {
      root.style.setProperty('--np-tint', playerCurrentTint)
      root.style.setProperty('--gl-nt', playerCurrentTint)
    } else {
      root.style.removeProperty('--np-tint')
      root.style.removeProperty('--gl-nt')
    }
  }, [playerCurrentTint])

  // Propagate the artwork palette (--np-pal-0/1/2) to :root so the immersive
  // player pane and lyrics side pane render the same animated color blobs as
  // the fullscreen player. Mirrors --np-tint's source logic: artwork → the
  // extracted 3-color palette; preset/custom → the single chosen color across
  // all blobs; default/none → cleared (blobs fall back to the transparent
  // :root defaults). --gl-n0/1/2 mirror it for the glass shell (neutral
  // @property defaults when cleared).
  useEffect(() => {
    const root = document.documentElement
    const palette =
      tweak.playerTintSource === 'artwork' && playingPalette
        ? playingPalette.map(c => vivify(c) ?? c)
      : playerCurrentTint ? [playerCurrentTint, playerCurrentTint, playerCurrentTint]
      : null
    if (palette) {
      const [n0, n1 = n0, n2 = n1] = palette
      root.style.setProperty('--np-pal-0', n0)
      root.style.setProperty('--np-pal-1', n1)
      root.style.setProperty('--np-pal-2', n2)
      root.style.setProperty('--gl-n0', n0)
      root.style.setProperty('--gl-n1', n1)
      root.style.setProperty('--gl-n2', n2)
    } else {
      for (const prop of ['--np-pal-0', '--np-pal-1', '--np-pal-2', '--gl-n0', '--gl-n1', '--gl-n2']) {
        root.style.removeProperty(prop)
      }
    }
  }, [tweak.playerTintSource, playingPalette, playerCurrentTint])

  // If the open album becomes empty after deletion, return to previous view.
  useEffect(() => {
    if (!viewAlbum || idx <= 0) return

    const currentCount = viewedAlbum?.tracks.length ?? 0
    if (currentCount === 0) {
      goBack()
      return
    }

    if (viewedAlbum == null && viewAlbumTrackCount === 0) {
      goBack()
    }
  }, [viewAlbum, idx, viewedAlbum?.tracks.length, viewedAlbum, viewAlbumTrackCount])

  // Only borrow the player tint when viewing an album that lacks its own
  // artwork, so track changes never re-trigger color extraction for albums
  // with covers.
  const albumBorrowedTint = viewAlbum && !viewAlbumArtworkPath && nowTrack ? playerCurrentTint : null

  // Album view tint follows the album being shown (independent of playback).
  // Vivified so it lands in the same saturated/mid-lightness range as the
  // playing-track tint.
  useEffect(() => {
    if (!viewAlbum) {
      setAlbumTint(null)
      setAlbumWash(null)
      setAlbumPalette(null)
      return
    }

    // No artwork to sample: borrow the color the player is currently showing
    // (so an album without a cover inherits the now-playing tint) instead of the
    // synthetic per-album hue. Only when a track is loaded; otherwise fall back
    // to the synthetic palette as before. With artwork, keep the synthetic value
    // as a brief placeholder until extraction resolves.
    const fallback = viewAlbumArtworkPath
      ? vivify(viewAlbumFallbackTint)
      : (albumBorrowedTint ?? vivify(viewAlbumFallbackTint))
    setAlbumTint(fallback)
    setAlbumWash(viewAlbumArtworkPath
      ? viewAlbumFallbackTint
      : (albumBorrowedTint ?? viewAlbumFallbackTint))
    // Synthetic palette placeholder (final value when there's no artwork); the
    // extracted palette overwrites it below once it resolves.
    setAlbumPalette(viewAlbum.palette.map(c => vivify(c) ?? c))

    if (!viewAlbumArtworkPath) return

    let cancelled = false
    const src = `crate://artwork/${encodeURIComponent(viewAlbumArtworkPath)}`
    void extractDominantColor(src).then(hex => {
      const tint = vivify(hex)
      if (cancelled || !tint) return
      setAlbumTint(tint)
      setAlbumWash(hex)
    })
    void extractPalette(src, 3).then(pal => {
      if (!cancelled && pal) setAlbumPalette(pal.map(c => vivify(c) ?? c))
    })

    return () => {
      cancelled = true
    }
  }, [viewAlbum, viewAlbumArtworkPath, viewAlbumFallbackTint, albumBorrowedTint])

  const sidebarKey = (() => {
    switch (view.kind) {
      case 'library':   return 'songs'
      case 'albums':    return 'albums'
      case 'artists':   return 'artists'
      case 'genres':    return 'genres'
      case 'recent':    return 'recent'
      case 'playlist':  return 'pl-' + view.playlist.id
      case 'artist':    return 'ar-' + view.artist.id
      case 'favoriteTracks': return 'pfavorites'
      case 'devices': return 'devices'
      case 'device': return `dev-${view.deviceId}-${view.section}`
      case 'duplicates': return 'duplicates'
      case 'comparison': return 'comparison'
      default:          return null
    }
  })()

  const beginSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!sidebarOpen) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)

    // On a narrow window the sidebar gives way to the toolbar pill: globals.css
    // caps --sb-w at --gl-sb-cap (a typed var, so it reads back in px). Stop
    // the drag there too, so the stored width is the one the user sees.
    const shellAtStart = windowRef.current
    const fitCap = interfaceBase !== 'classic' && shellAtStart
      ? Number.parseFloat(getComputedStyle(shellAtStart).getPropertyValue('--gl-sb-cap'))
      : Number.NaN
    const maxWidth = Number.isFinite(fitCap)
      ? clamp(Math.floor(fitCap), SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX)
      : SIDEBAR_WIDTH_MAX
    const shellLeft = shellAtStart?.getBoundingClientRect().left ?? 0

    // The sidebar card is pinned to the window's left edge. Update the CSS var
    // directly during drag so pointermove causes zero React re-renders, then
    // commit state once on pointerup.
    const onMove = (e: globalThis.PointerEvent) => {
      const shell = windowRef.current
      if (!shell) return
      const nextWidth = clamp(Math.round(e.clientX - shellLeft), SIDEBAR_WIDTH_MIN, maxWidth)
      sidebarWidthRef.current = nextWidth
      shell.style.setProperty('--gl-sb-pref', `${nextWidth}px`)
    }

    const stop = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', stop)
      document.removeEventListener('pointercancel', stop)
      document.body.style.userSelect = ''
      setSidebarWidth(sidebarWidthRef.current)
      setIsResizingSidebar(false)

      try {
        window.localStorage.setItem(profileKey(SIDEBAR_WIDTH_STORAGE_KEY), String(sidebarWidthRef.current))
      } catch { /* ignore */ }
    }

    setIsResizingSidebar(true)
    document.body.style.userSelect = 'none'
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', stop)
    document.addEventListener('pointercancel', stop)
  }

  const beginLyricsSideResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!showLyricsSidePane) return
    event.preventDefault()
    const handleEl = event.currentTarget
    handleEl.setPointerCapture?.(event.pointerId)

    // The handle is centered on the lyrics card's left edge; the card's right
    // edge (next to the player card, or the dock edge) stays put while dragging.
    const handleRect = handleEl.getBoundingClientRect()
    const cardRight = handleRect.left + handleRect.width / 2 + effectiveLyricsWidth
    const shellAtStart = windowRef.current
    const lyricsPaneEl = shellAtStart?.querySelector<HTMLElement>('.lyrics-side-pane') ?? null
    const lyricsRightOffset = interfaceBase === 'classic' ? 0 : lyricsCardRight
    const playerOffset = playerCardShown ? PLAYER_CARD_WIDTH : 0

    const applyLyricsDragGeometry = (widthPx: number) => {
      lyricsPaneEl?.style.setProperty('--lyrics-side-w', `${widthPx}px`)
      handleEl.style.right = `${lyricsRightOffset + widthPx}px`
      windowRef.current?.style.setProperty('--gl-content-r', `${playerOffset + widthPx + DOCK_CONTENT_GAP}px`)
    }

    const onMove = (e: globalThis.PointerEvent) => {
      const nextWidth = clamp(Math.round(cardRight - e.clientX), LYRICS_SIDE_WIDTH_MIN, LYRICS_SIDE_WIDTH_MAX)
      lyricsSideWidthRef.current = nextWidth
      applyLyricsDragGeometry(nextWidth)
    }

    const stop = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', stop)
      document.removeEventListener('pointercancel', stop)
      document.body.style.userSelect = ''

      const committed = panelLayout({
        width: viewportWidth,
        sidebarWidth: sidebarWidthRef.current,
        sidebarOpen: sidebarPreferredOpen,
        playerOpen: playerPaneOpen && canShowPlayerPane,
        lyricsOpen: true,
        lyricsWidth: lyricsSideWidthRef.current,
      })
      applyLyricsDragGeometry(committed.lyricsWidth)
      setLyricsSideWidth(lyricsSideWidthRef.current)
      setIsResizingLyricsSide(false)

      try {
        window.localStorage.setItem(profileKey(LYRICS_SIDE_WIDTH_STORAGE_KEY), String(lyricsSideWidthRef.current))
      } catch { /* ignore */ }
    }

    setIsResizingLyricsSide(true)
    document.body.style.userSelect = 'none'
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', stop)
    document.addEventListener('pointercancel', stop)
  }

  function renderContent(view: View = history[idx]) {
    switch (view.kind) {
      case 'library':
        return <LibraryView />
      case 'recent':
        return <AlbumsView mode="recent" onSelect={al => navigate({ kind: 'album', album: al })} />
      case 'albums':
        return <AlbumsView onSelect={al => navigate({ kind: 'album', album: al })} />
      case 'album':
        return <AlbumView album={view.album} />
      case 'artists':
        return <ArtistsView onSelect={ar => navigate({ kind: 'artist', artist: ar })} />
      case 'artist':
        return (
          <ArtistView
            artist={view.artist}
            onSelectAlbum={al => navigate({ kind: 'album', album: al })}
          />
        )
      case 'favoriteTracks':
        return (
          <PlaylistView
            kind="favoriteTracks"
            playlist={{
              id: 'pfavorites',
              name: 'Temas favoritos',
              count: favoriteTracks.length,
              kind: 'smart',
              icon: 'heartF',
              tracks: favoriteTracks,
            }}
          />
        )
      case 'playlist':
        return <PlaylistView kind="playlist" playlist={view.playlist} />
      case 'search':
        return (
          <SearchView
            query={searchQuery}
            onSelectAlbum={al => navigate({ kind: 'album', album: al })}
            onSelectArtist={ar => navigate({ kind: 'artist', artist: ar })}
          />
        )
      case 'settings':
        return (
          <SettingsView
            tweak={tweak}
            setTweak={setTweak}
            activeTab={settingsTab}
            playbackSubTab={settingsPlaybackTab}
            onConnectDevice={setConnectTarget}
          />
        )
      case 'import':
        return <ImportView />
      case 'devices':
        return (
          <DevicesView
            dashboardTab={dashboardTab}
          />
        )
      case 'device':
        if (view.section === 'dashboard') {
          return (
            <DevicesView
              deviceId={view.deviceId}
              dashboardTab={dashboardTab}
            />
          )
        }
        if (view.section === 'sync') return <DeviceSyncView deviceId={view.deviceId} syncTab={syncTab} onSyncTabChange={setSyncTab} />
        return <DeviceLibraryView deviceId={view.deviceId} section={view.section} />
      case 'genres':
        return <GenresView onSelectAlbum={al => navigate({ kind: 'album', album: al })} />
      case 'metadataFix':
        return <MetadataFixView trackIds={view.trackIds} missingCount={view.missingCount} onDone={goBack} />
      case 'duplicates':
        return <DuplicateReviewView candidateId={view.candidateId} />
      case 'comparison':
        return <ComparisonView />
      default:
        return <LibraryView />
    }
  }

  const navigateInterface = (route: string) => {
    navigate(resolveRoute(route, useLibraryStore.getState()))
  }
  const isProgrammedInterfaceActive = customSelected && interfacePackage?.manifest.kind === 'code'
  const showProgrammedInterface = isProgrammedInterfaceActive && !hostRouteVisible
  useInterfaceBridge(navigateInterface, viewRoute(view), isProgrammedInterfaceActive)
  useEffect(() => {
    if (!window.api?.interfaces) return
    if (!showProgrammedInterface) {
      void window.api.interfaces.setGuestVisible(false).catch(() => {})
      return
    }
    let visible: boolean | undefined
    const sync = () => {
      const covered = !!document.querySelector('.modal-backdrop, [aria-modal="true"], .context-menu, .activity-center.fullscreen, .np-full')
      const next = !covered
      if (next !== visible) { visible = next; void window.api.interfaces.setGuestVisible(next).catch(() => {}) }
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-modal'] })
    return () => { observer.disconnect(); void window.api.interfaces.setGuestVisible(false).catch(() => {}) }
  }, [showProgrammedInterface])
  const interfaceAction = (action: () => Promise<unknown>) => {
    void action().catch(error => setInterfaceNotice(error instanceof Error ? error.message : String(error)))
  }

  // Floating shell geometry contract: inline vars + state classes on .window,
  // inherited by every floating surface (globals.css derives the toolbar /
  // island insets from these). Visibility follows the mounted-and-open state
  // so content starts reclaiming space as soon as a card begins to leave.
  const playerCardShown = playerPaneVisible && isPlayerPaneOpen
  const lyricsCardShown = lyricsSidePaneVisible && showLyricsSidePane
  const islandShown = bottomPlayerVisible && showBottomPlayer
  const dockWidth =
    (playerCardShown ? PLAYER_CARD_WIDTH : 0)
    + (lyricsCardShown ? effectiveLyricsWidth : 0)
  // The lyrics card sits left of the player card (or at the dock edge alone).
  const lyricsCardRight = playerCardShown ? PLAYER_CARD_WIDTH : 0
  const shellStyle = {
    // The user's sidebar width. globals.css derives the effective --sb-w from
    // it, capped on narrow windows so the toolbar pill keeps its minimum width.
    '--gl-sb-pref': `${sidebarWidth}px`,
    '--gl-content-l': sidebarOpen ? `calc(var(--sb-w) + ${SIDEBAR_CONTENT_GAP}px)` : '0px',
    '--gl-content-r': dockWidth > 0 ? `${dockWidth + DOCK_CONTENT_GAP}px` : '0px',
    '--gl-lyrics-r': `${lyricsCardRight}px`,
  } as CSSProperties
  const shellClassName = [
    'window',
    sidebarOpen && 'gl-sidebar-open',
    playerCardShown && 'gl-pane-open',
    lyricsCardShown && 'gl-lyrics-open',
    islandShown && 'gl-island-open',
    isResizingSidebar && 'layout-resizing-sidebar',
    isResizingLyricsSide && 'layout-resizing-lyrics-side',
    isResizingWindow && 'layout-resizing-window',
  ].filter(Boolean).join(' ')
  // Device and Preferences sections no longer fit a second toolbar row; they
  // render as a centered segmented stack at the top of the content instead.
  const SelectedPlayerBar = interfaceBase === 'classic' ? ClassicPlayerBar : PlayerBottomBar
  const showSectionNav = view.kind === 'devices' || view.kind === 'device' || view.kind === 'settings'

  const sectionNavigation = (
    showSectionNav && (
              <div className="gl-section-nav">
                {view.kind === 'devices' && selectedDeviceId && (
                  <DeviceSectionTabs
                    deviceId={selectedDeviceId}
                    section="dashboard"
                    onNavigate={navigate}
                  />
                )}
                {view.kind === 'device' && (
                  <DeviceSectionTabs
                    deviceId={view.deviceId}
                    section={view.section}
                    onNavigate={navigate}
                  />
                )}
                {((view.kind === 'device' && view.section === 'dashboard') || view.kind === 'devices') && (
                  <DeviceNavbarSubTabs
                    tabs={DEVICE_DASHBOARD_SUBTABS}
                    active={dashboardTab}
                    ariaLabel="Vista del resumen del dispositivo"
                    onChange={setDashboardTab}
                  />
                )}
                {view.kind === 'device' && view.section === 'sync' && (
                  <DeviceNavbarSubTabs
                    tabs={DEVICE_SYNC_SUBTABS}
                    active={syncTab}
                    ariaLabel="Vista de sincronización"
                    idPrefix="device-sync"
                    onChange={setSyncTab}
                  />
                )}
                {view.kind === 'settings' && (
                  <SettingsSectionTabs active={settingsTab} onChange={setSettingsTab} />
                )}
                {view.kind === 'settings' && settingsTab === 'reproduccion' && (
                  <DeviceNavbarSubTabs
                    tabs={SETTINGS_PLAYBACK_SUBTABS}
                    active={settingsPlaybackTab}
                    ariaLabel="Subsecciones de reproducción"
                    onChange={setSettingsPlaybackTab}
                  />
                )}
              </div>
            )
  )

  return (
    <div className="desktop">
      <div ref={windowRef} data-interface={interfaceBase} className={`${shellClassName}${customSelected && hostRouteVisible ? ' if-show-host' : ''}`} style={shellStyle}>
        {/* Thin drag strip along the top edge so the window stays draggable
            with the sidebar hidden. First in tree order so the no-drag
            controls rendered later still carve themselves out of it. */}
        <div className="gl-drag-strip" aria-hidden="true" />
        {/* With the sidebar hidden: the grab spot beside the traffic lights,
            left of the toolbar pill (hidden by CSS while the sidebar shows). */}
        <div className="gl-drag-corner" aria-hidden="true" />

        <div className="classic-frame" hidden={customSelected && !hostRouteVisible}>
        <Sidebar
          setView={navigate}
          selectedKey={sidebarKey}
          isOpen={sidebarOpen}
          translucent={tweak.translucent}
          onSelectPlaylist={pl => navigate({ kind: 'playlist', playlist: pl })}
          onSelectArtist={ar => navigate({ kind: 'artist', artist: ar })}
          onSelectFavoriteTracks={() => navigate({ kind: 'favoriteTracks' })}
          favoriteTracksCount={favoriteTracks.length}
          onConnectDevice={setConnectTarget}
        />

        {sidebarOpen && (
          <div
            className={`layout-resize-handle sidebar-resize-handle ${isResizingSidebar ? 'active' : ''}`}
            style={{ left: 'var(--sb-w)' }}
            onPointerDown={beginSidebarResize}
            aria-hidden
          />
        )}

        <div className={`main-area ${sidebarOpen ? 'with-sidebar' : 'without-sidebar'}`}>
          <AppToolbar
            view={view}
            history={history}
            idx={idx}
            onBack={goBack}
            onForward={goForward}
            onNavigate={navigate}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            searchScope={searchScope}
            onSearchScopeChange={setSearchScope}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => { if (sidebarOpen) setSidebarOpen(false); else { setSidebarOpen(true); setLyricsSidePaneOpen(false) } }}
            playerPaneOpen={isPlayerPaneOpen}
            canTogglePlayerPane={canShowPlayerPane}
            onTogglePlayerPane={() => setPlayerPaneOpen(open => !open)}
            contentScrolled={interfaceBase === 'classic' || contentScrolled}
          />
          <AppActivityCenter
            onAction={(actionId, item) => { void handleActivityAction(actionId, item) }}
          />
          {interfaceBase === 'classic' && <div className="classic-section-nav">{sectionNavigation}</div>}
          <div
            ref={contentRef}
            className="content"
            onScroll={handleContentScroll}
          >
            {interfaceBase !== 'classic' && sectionNavigation}
            <Suspense fallback={null}>{renderContent()}</Suspense>
          </div>
          {/* Frosted edge the content scrolls under, behind the toolbar. */}
          <div className="gl-scroll-edge" aria-hidden="true" />
        </div>

        {!duplicateReviewOpen && (playerPaneVisible || lyricsSidePaneVisible) && (
          <div className="np-dock-lateral">
            {playerPaneVisible && (
              <PlayerPane
                isOpen={isPlayerPaneOpen}
                onExpand={() => {
                  setLyricsSidePaneOpen(false)
                  setExpanded(true)
                }}
                onCollapse={() => {
                  setPlayerPaneOpen(false)
                }}
                lyricsSidePaneOpen={lyricsSidePaneOpen && canShowPlayerPane}
                onToggleLyricsSidePane={() => setLyricsSidePaneOpen(open => !open)}
                onOpenAlbum={album => navigate({ kind: 'album', album })}
                onOpenArtist={artist => navigate({ kind: 'artist', artist })}
              />
            )}

            {lyricsSidePaneVisible && (
              <div
                className={`layout-resize-handle lyrics-side-resize-handle ${isResizingLyricsSide ? 'active' : ''}`}
                style={{ right: `${(interfaceBase === 'classic' ? 0 : lyricsCardRight) + effectiveLyricsWidth}px` }}
                onPointerDown={beginLyricsSideResize}
                aria-hidden
              />
            )}

            {lyricsSidePaneVisible && (
              <LyricsSidePane
                closing={lyricsSidePaneClosing || !showLyricsSidePane}
                width={effectiveLyricsWidth}
                onClose={() => setLyricsSidePaneOpen(false)}
              />
            )}
          </div>
        )}

        </div>

        {(!customSelected || hostRouteVisible) && !duplicateReviewOpen && bottomPlayerVisible && (
          <div className={`player-dock ${
            (isBottomPlayerClosing || bottomPlayerClosing) ? 'collapsed' : bottomPlayerPriming ? 'priming' : 'open'
          } ${bottomPlayerEntering && !(isBottomPlayerClosing || bottomPlayerClosing) ? 'entering' : ''}`}>
            {!expanded && !isBottomPlayerClosing && !bottomPlayerClosing && <UpNextToast variant="bottom" />}
            <div className="player-dock-inner">
              <Suspense fallback={null}>
                <SelectedPlayerBar
                  closing={isBottomPlayerClosing || bottomPlayerClosing}
                  viewKey={view}
                  onExpand={() => {
                    setLyricsSidePaneOpen(false)
                    setExpanded(true)
                  }}
                  onShowPanel={() => setPlayerPaneOpen(true)}
                  onOpenTrackMenu={islandTrackActions.openTrackMenu}
                  lyricsSidePaneOpen={lyricsSidePaneOpen && canShowPlayerPane}
                  onToggleLyricsSidePane={() => setLyricsSidePaneOpen(open => !open)}
                  onOpenAlbum={album => navigate({ kind: 'album', album })}
                  onOpenArtist={artist => navigate({ kind: 'artist', artist })}
                />
              </Suspense>
            </div>
          </div>
        )}
        {customSelected && !hostRouteVisible && (
          <div className="if-host-canvas">
            <InterfaceBoundary key={`${interfaceSelection.activeId}:${interfaceSelection.activeRevision}`} onRecover={() => interfaceAction(() => useInterfaceStore.getState().activate('crate-glass'))}>
              {interfacePackage?.manifest.kind === 'declarative' ? (
                <Suspense fallback={<div className="if-recovery">Cargando interfaz…</div>}>
                  <DeclarativeInterface manifest={interfacePackage.manifest} onNavigateHost={navigateInterface} renderHostView={route => {
                    try { return <Suspense fallback={null}>{renderContent(resolveRoute(route, useLibraryStore.getState()))}</Suspense> }
                    catch (error) { return <div className="if-recovery" role="alert">{error instanceof Error ? error.message : 'Pantalla no disponible.'}</div> }
                  }} />
                </Suspense>
              ) : <div className="if-recovery">{interfacePackage ? 'Cargando interfaz programada…' : 'Cargando interfaz…'}</div>}
            </InterfaceBoundary>
          </div>
        )}
        {(customSelected || interfaceSelection.trial) && (
          <div className={`if-host-controls${interfaceSelection.trial ? ' is-trial' : ''}`} role="region" aria-label="Controles de interfaz de Crate">
            <span className="if-host-name">{interfacePackage?.manifest.name ?? 'Interfaz personalizada'}</span>
            {hostRouteVisible && <button onClick={() => setHostRouteVisible(false)}>Volver a mi interfaz</button>}
            <button onClick={() => navigateInterface('library')}>Biblioteca de Crate</button>
            <button onClick={() => { setSettingsTab('apariencia'); navigateInterface('settings') }}>Interfaces</button>
            {interfaceSelection.trial && <button className="if-host-confirm" onClick={() => interfaceAction(() => useInterfaceStore.getState().confirm())}>Conservar</button>}
            <button onClick={() => interfaceAction(() => interfaceSelection.trial ? useInterfaceStore.getState().revert() : useInterfaceStore.getState().activate('crate-glass'))}>{interfaceSelection.trial ? 'Revertir' : 'Restaurar diseño incluido'}</button>
          </div>
        )}
        {(interfaceNotice || interfaceSelection.reason) && <div className="if-host-notice" role="status">{interfaceNotice ?? interfaceSelection.reason}<button onClick={() => { setInterfaceNotice(null); useInterfaceStore.setState({ selection: { ...interfaceSelection, reason: undefined } }) }}>Cerrar</button></div>}
        {islandTrackActions.elements}

        {!duplicateReviewOpen && expanded && nowTrack && (
          <Suspense fallback={null}>
            <NowPlayingFull onCollapse={() => setExpanded(false)} />
          </Suspense>
        )}

        {!duplicateReviewOpen && <LyricsCandidates />}
        {setupWizardOpen && (
          <Suspense fallback={null}>
            <LibrarySetupWizard
              onComplete={async () => {
                await Promise.all([loadLibraryLocations(), refresh()])
                setSetupWizardOpen(false)
              }}
            />
          </Suspense>
        )}
        {connectTarget && (
          <Suspense fallback={null}>
            <DeviceConnectModal
              target={connectTarget}
              artworkMaxEdge={tweak.deviceArtworkMaxEdge}
              onConnected={device => {
                setConnectTarget(null)
                navigate({ kind: 'device', deviceId: device.id, section: 'dashboard' })
              }}
              onClose={() => setConnectTarget(null)}
            />
          </Suspense>
        )}
      </div>
    </div>
  )
}
