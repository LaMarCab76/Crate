import { memo } from 'react'
import type { LibraryProvider, SourceBadgePresentation, SourceDisplayPreferences } from '@shared/types/library-locations'
import { useLibraryLocationsStore, type LibraryLocation } from '@renderer/stores/libraryLocationsStore'
import { useTweakStore } from '@renderer/stores/settingsStore'
import { Icon } from './Icon'

export const SOURCE_ICON_OPTIONS = [
  'folder',
  'library',
  'computer',
  'cloud',
  'album',
  'song',
  'device',
  'headphones',
  'speaker',
] as const

interface SourceBadgeProps {
  folderId?: number | null
  folderIds?: readonly (number | null | undefined)[]
  provider?: LibraryProvider
  className?: string
  compact?: boolean
  appearance?: 'badge' | 'plain' | 'icon'
  locationOverride?: LibraryLocation
}

const locationsByIdCache = new WeakMap<readonly LibraryLocation[], Map<number, LibraryLocation>>()

function getLocationsById(locations: readonly LibraryLocation[]): Map<number, LibraryLocation> {
  let map = locationsByIdCache.get(locations)
  if (!map) {
    map = new Map<number, LibraryLocation>()
    for (let i = 0; i < locations.length; i++) {
      const location = locations[i]
      map.set(location.id, location)
    }
    locationsByIdCache.set(locations, map)
  }
  return map
}

function ProviderPart({
  config,
  presentation,
}: {
  config: SourceDisplayPreferences['providers'][LibraryProvider]
  presentation: SourceBadgePresentation
}) {
  return (
    <span className="source-badge-part">
      {(presentation === 'icon' || presentation === 'both') && <Icon name={config.icon} size={12} />}
      {(presentation === 'name' || presentation === 'both') && <span>{config.name}</span>}
    </span>
  )
}

function describeLocations(
  ids: readonly number[],
  locationsById: Map<number, LibraryLocation>,
  providers: SourceDisplayPreferences['providers'],
): string {
  const parts: string[] = []
  for (let i = 0; i < ids.length; i++) {
    const location = locationsById.get(ids[i])
    if (location != null) {
      parts.push(`${location.name} · ${providers[location.provider].name} · ${location.remotePath ?? location.path}`)
    }
  }
  return parts.length > 0
    ? parts.join('\n')
    : 'Varias ubicaciones de biblioteca'
}

function SourceBadgeInner({
  folderId,
  folderIds,
  provider: providerFallback = 'local',
  className = '',
  compact = false,
  appearance = 'badge',
  locationOverride,
}: SourceBadgeProps) {
  const locations = useLibraryLocationsStore(state => state.locations)
  const prefs = useTweakStore(state => state.tweak.sourceDisplay)
  const locationsById = getLocationsById(locations)

  let firstId: number | null = null
  let uniqueIds: number[] | null = null
  if (folderIds == null) {
    firstId = folderId ?? null
  } else {
    for (let i = 0; i < folderIds.length; i++) {
      const id = folderIds[i]
      if (id == null) continue
      if (firstId == null) {
        firstId = id
      } else if (id !== firstId) {
        if (!uniqueIds) uniqueIds = [firstId, id]
        else if (!uniqueIds.includes(id)) uniqueIds.push(id)
      }
    }
  }

  const appearanceClass = appearance === 'plain' ? ' plain' : ''
  const location = locationOverride
    ?? (firstId == null ? null : locationsById.get(firstId) ?? null)
  const provider = location?.provider ?? providerFallback
  const providerConfig = prefs.providers[provider]
  const fullName = location?.name ?? providerConfig.name
  const fullPath = location?.remotePath ?? location?.path ?? 'Ubicación no disponible'
  const accessibleName = `${fullName} · ${providerConfig.name} · ${fullPath}`
  // Items spread over several library locations name every one of them, in
  // both the full badge and the icon-only form (album / artist cards).
  const isMixed = uniqueIds != null
  const mixedTitle = uniqueIds != null ? describeLocations(uniqueIds, locationsById, prefs.providers) : ''

  if (appearance === 'icon') {
    return (
      <span
        className={`source-badge icon-only ${className}`}
        title={isMixed ? mixedTitle : accessibleName}
        aria-label={isMixed ? `Varias fuentes. ${mixedTitle}` : accessibleName}
      >
        <Icon name={isMixed ? 'library' : provider === 'onedrive' ? 'cloud' : 'folder'} size={14} />
      </span>
    )
  }

  if (isMixed) {
    return (
      <span className={`source-badge${compact ? ' compact' : ''}${appearanceClass} mixed ${className}`} title={mixedTitle} aria-label={`Varias fuentes. ${mixedTitle}`}>
        <Icon name="library" size={12} />
        <span>Varias fuentes</span>
      </span>
    )
  }

  const showLocation = prefs.identity === 'location' || prefs.identity === 'both'
  const showProvider = prefs.identity === 'provider' || prefs.identity === 'both'
  const locationIcon = location?.displayIcon ?? (provider === 'onedrive' ? 'cloud' : 'folder')

  return (
    <span
      className={`source-badge${compact ? ' compact' : ''}${appearanceClass} ${className}`}
      title={accessibleName}
      aria-label={accessibleName}
    >
      {showLocation && (
        <span className="source-badge-part">
          {(prefs.locationPresentation === 'icon' || prefs.locationPresentation === 'both') && (
            <Icon name={locationIcon} size={12} />
          )}
          {(prefs.locationPresentation === 'name' || prefs.locationPresentation === 'both') && <span>{fullName}</span>}
        </span>
      )}
      {showLocation && showProvider && <span className="source-badge-separator" aria-hidden>·</span>}
      {showProvider && <ProviderPart config={providerConfig} presentation={prefs.providerPresentation} />}
    </span>
  )
}

export const SourceBadge = memo(SourceBadgeInner)
