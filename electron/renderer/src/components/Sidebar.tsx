import { type CSSProperties, type KeyboardEvent, memo, useMemo } from 'react'
import type { Artist, Playlist } from '@shared/types/library'
import { Artwork } from './Artwork'
import type { DeviceConnectTarget } from './DeviceConnectModal'
import { Icon, type IconName } from './Icon'
import type { View } from '@renderer/runtime/navigation'
import { useDeviceStore } from '@renderer/stores/deviceStore'
import { useDuplicateStore } from '@renderer/stores/duplicateStore'
import { useComparisonStore } from '@renderer/stores/comparisonStore'
import {
  useFavoriteArtists,
  useLibraryStore,
  usePlaylists,
  useTrackCount,
} from '@renderer/stores/libraryStore'
import { visibleSidebarDevices } from '@renderer/utils/sidebarDevices'
import crateLogo from '@renderer/assets/crate-logo.png'

interface SidebarProps {
  setView: (v: View) => void
  selectedKey: string | null
  translucent: boolean
  isOpen: boolean
  onSelectPlaylist: (p: Playlist) => void
  onSelectArtist: (a: Artist) => void
  onSelectFavoriteTracks: () => void
  favoriteTracksCount: number
  onConnectDevice: (target: DeviceConnectTarget) => void
}

// Sidebar rows are role="button" divs: Enter/Space activate them like buttons.
function activateOnKey(action: () => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    action()
  }
}

function SectionLabel({ label, onAdd, title }: { label: string; onAdd?: () => void; title?: string }) {
  return (
    <div className="sb-section-label">
      <span>{label}</span>
      {onAdd && (
        <span className="add" onClick={onAdd} onKeyDown={activateOnKey(onAdd)} title={title} role="button" tabIndex={0}>
          <Icon name="plus" size={12} stroke={1.8} />
        </span>
      )}
    </div>
  )
}

interface SidebarItemProps {
  id: string
  selectedKey: string | null
  icon: IconName
  label: string
  badge?: string | number
  onClick: () => void
}

const Item = memo(function Item({ id, selectedKey, icon, label, badge, onClick }: SidebarItemProps) {
  return (
    <div className={`sb-item ${selectedKey === id ? 'active' : ''}`} onClick={onClick} onKeyDown={activateOnKey(onClick)} role="button" tabIndex={0}>
      <span className="ic"><Icon name={icon} size={15} /></span>
      <span>{label}</span>
      {badge != null && <span className="badge">{badge}</span>}
    </div>
  )
})

export function Sidebar({
  setView,
  selectedKey,
  translucent,
  isOpen,
  onSelectPlaylist,
  onSelectArtist,
  onSelectFavoriteTracks,
  favoriteTracksCount,
  onConnectDevice,
}: SidebarProps) {
  const artists = useFavoriteArtists()
  const playlists = usePlaylists()
  const trackCount = useTrackCount()
  const pickFolder = useLibraryStore(s => s.pickFolder)
  const addFolder = useLibraryStore(s => s.addFolder)
  const devices = useDeviceStore(s => s.devices)
  const candidates = useDeviceStore(s => s.candidates)
  const duplicateCount = useDuplicateStore(s => s.summary.pendingCount)
  const reviewCount = useComparisonStore(s => s.status?.counts.review ?? 0)

  const addLibrary = async () => {
    const picked = await pickFolder()
    if (picked) await addFolder(picked)
  }
  const addDevice = () => setView({ kind: 'devices' })

  const visibleDevices = useMemo(() => visibleSidebarDevices(devices), [devices])
  const visibleCandidates = useMemo(() => {
    const connectedRoots = new Set(devices.map(device => device.rootPath))
    return candidates.filter(candidate => !connectedRoots.has(candidate.rootPath))
  }, [candidates, devices])

  return (
    <div
      className={`sidebar ${translucent ? '' : 'solid'} ${isOpen ? 'sidebar-open' : 'sidebar-collapsed'}`}
      aria-hidden={!isOpen}
    >
      {/* Drag spacer: the macOS traffic lights sit inside it, above the content. */}
      <div className="sb-header" style={{ WebkitAppRegion: 'drag' } as CSSProperties} />

      <div className="sb-scroll">
        <div className="sb-brand">
          <img src={crateLogo} alt="" width={28} height={28} draggable={false} />
          Crate
        </div>

        <SectionLabel label="Library" onAdd={addLibrary} title="Add library folder" />
        <Item id="songs" selectedKey={selectedKey} icon="song" label="Songs" badge={trackCount > 0 ? trackCount : undefined} onClick={() => setView({ kind: 'library' })} />
        <Item id="albums" selectedKey={selectedKey} icon="album" label="Albums" onClick={() => setView({ kind: 'albums' })} />
        <Item id="artists" selectedKey={selectedKey} icon="artist" label="Artists" onClick={() => setView({ kind: 'artists' })} />
        <Item id="genres" selectedKey={selectedKey} icon="genre" label="Genres" onClick={() => setView({ kind: 'genres' })} />
        <Item id="recent" selectedKey={selectedKey} icon="recent" label="Recently Added" onClick={() => setView({ kind: 'recent' })} />
        <Item id="duplicates" selectedKey={selectedKey} icon="duplicate" label="Duplicados" badge={duplicateCount > 0 ? duplicateCount : undefined} onClick={() => setView({ kind: 'duplicates' })} />
        <Item id="comparison" selectedKey={selectedKey} icon="compare" label="Comparar" badge={reviewCount || undefined} onClick={() => setView({ kind: 'comparison' })} />

        <SectionLabel label="Devices" onAdd={addDevice} title="Administrar dispositivos" />
        {visibleDevices.length === 0 && (
          <Item id="devices" selectedKey={selectedKey} icon="device" label="Ajustes de dispositivos" onClick={() => setView({ kind: 'devices' })} />
        )}
        {visibleDevices.map(device => {
          const deviceKeyPrefix = `dev-${device.id}-`
          const openDevice = () => setView({ kind: 'device', deviceId: device.id, section: 'dashboard' })
          return (
            <div className="sb-device-group" key={device.id}>
              <div
                className={`sb-item sb-device-row ${selectedKey?.startsWith(deviceKeyPrefix) ? 'active' : ''}`}
                onClick={openDevice}
                onKeyDown={activateOnKey(openDevice)}
                role="button"
                tabIndex={0}
                title={device.rootPath}
              >
                <span className="ic"><Icon name="device" size={15} /></span>
                <span>{device.name}</span>
                <span className={`badge ${device.isAvailable ? 'online' : ''}`}>{device.isAvailable ? 'on' : 'off'}</span>
              </div>
            </div>
          )
        })}
        {visibleCandidates.map(candidate => {
          const connectCandidate = () => onConnectDevice({
            token: candidate.token,
            displayPath: candidate.rootPath,
            name: candidate.name,
            hasCrateState: candidate.hasCrateState,
          })
          return (
            <div
              className="sb-item sb-candidate"
              key={candidate.rootPath}
              onClick={connectCandidate}
              onKeyDown={activateOnKey(connectCandidate)}
              role="button"
              tabIndex={0}
              title={candidate.rootPath}
            >
              <span className="ic"><Icon name="plus" size={15} /></span>
              <span>{candidate.name}</span>
              <span className="badge">{candidate.hasRockbox ? 'RB' : 'Crate'}</span>
            </div>
          )
        })}

        <SectionLabel label="Playlists" />

        <div
          className={`sb-item ${selectedKey === 'pfavorites' ? 'active' : ''}`}
          onClick={() => onSelectFavoriteTracks()}
          onKeyDown={activateOnKey(onSelectFavoriteTracks)}
          role="button"
          tabIndex={0}
        >
          <span className="ic">
            <Icon name="heartF" size={15} />
          </span>
          <span>Temas favoritos</span>
          <span className="badge">{favoriteTracksCount}</span>
        </div>

        {playlists.map(p => (
          <div
            key={p.id}
            className={`sb-item ${selectedKey === 'pl-' + p.id ? 'active' : ''}`}
            onClick={() => onSelectPlaylist(p)}
            onKeyDown={activateOnKey(() => onSelectPlaylist(p))}
            role="button"
            tabIndex={0}
          >
            <span className="ic">
              <Icon name={p.kind === 'smart' ? 'sparkle' : p.icon || 'note'} size={15} />
            </span>
            <span>{p.name}</span>
            <span className="badge">{p.count}</span>
          </div>
        ))}

        <SectionLabel label="Favorite Artists" onAdd={() => setView({ kind: 'artists' })} title="Manage favorites" />
        {artists.length === 0 ? (
          <div className="sb-item sb-empty">
            <span>No tienes artistas favoritos</span>
          </div>
        ) : (
          artists.slice(0, 5).map(ar => (
            <div
              key={ar.id}
              className={`sb-item ${selectedKey === 'ar-' + ar.id ? 'active' : ''}`}
              onClick={() => onSelectArtist(ar)}
              onKeyDown={activateOnKey(() => onSelectArtist(ar))}
              role="button"
              tabIndex={0}
            >
              <span className="ic">
                {ar.artworkPath ? (
                  <span className="sb-artist-art">
                    <Artwork album={ar} radius={5} />
                  </span>
                ) : (
                  <span className="sb-artist-art" style={{ background: `linear-gradient(135deg, ${ar.palette[1]}, ${ar.palette[0]})` }} />
                )}
              </span>
              <span>{ar.name}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
