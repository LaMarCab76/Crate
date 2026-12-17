import { Artwork } from './Artwork'
import { useAlbumByUiId } from '@renderer/stores/libraryStore'
import { usePlaybackStore } from '@renderer/stores/playbackStore'
import { useQueueStore } from '@renderer/stores/queueStore'
import { useTweakStore } from '@renderer/stores/settingsStore'
import { shouldShowUpNextToast } from '@renderer/utils/upNextToast'

interface UpNextToastProps {
  variant: 'bottom' | 'side'
  enabled?: boolean
}

export function UpNextToast({ variant, enabled = true }: UpNextToastProps) {
  const startSec = useTweakStore(s => s.tweak.upNextToastStartSec)
  const endSec = useTweakStore(s => s.tweak.upNextToastEndSec)
  const upNext = useQueueStore(s => s.tracks[s.currentIndex + 1] ?? null)
  const upNextAlbum = useAlbumByUiId(upNext?.albumId)

  // Select a derived boolean so 4 Hz positionSec ticks only trigger a re-render
  // when the toast crosses its visibility window boundary.
  const show = usePlaybackStore(s => {
    if (!enabled || !upNext) return false
    const remainingSec = s.durationSec > 0 ? s.durationSec - s.positionSec : 0
    return shouldShowUpNextToast({
      enabled,
      hasTrack: s.currentTrack != null,
      hasUpNext: true,
      status: s.status,
      durationSec: s.durationSec,
      remainingSec,
      startSec,
      endSec,
    })
  })

  if (variant === 'side') {
    if (!upNext) return null
    return (
      <div className={`up-next-inline${show ? ' show' : ''}`} aria-hidden={!show}>
        <div className="up-next-inline-row">
          <div className="art"><Artwork album={upNextAlbum} radius={6} /></div>
          <div className="info">
            <div className="label">A continuación</div>
            <div className="t">{upNext.t}</div>
            <div className="a">{upNext.artist}</div>
          </div>
        </div>
      </div>
    )
  }

  if (!show || !upNext) return null

  return (
    <div className={`up-next-toast up-next-toast-${variant}`} aria-hidden={!show}>
      <div className="art"><Artwork album={upNextAlbum} radius={6} /></div>
      <div className="info">
        <div className="label">A continuación</div>
        <div className="t">{upNext.t}</div>
        <div className="a">{upNext.artist}</div>
      </div>
    </div>
  )
}
