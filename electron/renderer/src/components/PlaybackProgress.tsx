import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { usePlaybackStore } from '@renderer/stores/playbackStore'
import { useQueueStore } from '@renderer/stores/queueStore'

export function formatRemainingDuration(totalSec: number): string {
  const total = Math.max(0, Math.floor(totalSec))
  const hh = Math.floor(total / 3600)
  const mm = Math.floor((total % 3600) / 60)
  const ss = total % 60
  if (hh > 0) return `${hh}:${mm.toString().padStart(2, '0')}:${ss.toString().padStart(2, '0')}`
  return `${mm}:${ss.toString().padStart(2, '0')}`
}

interface QueueRemainingTimeProps {
  upcomingDurationSec: number
  active: boolean
  className: string
  suffix?: string
}

// Leaf component isolating the queue remaining countdown from parent player
// containers. Selecting integer seconds reduces updates from 4 Hz to 1 Hz while
// visible, and 0 Hz whenever hidden.
export function QueueRemainingTime({
  upcomingDurationSec,
  active,
  className,
  suffix = ' remaining',
}: QueueRemainingTimeProps) {
  const totalRemainingSec = usePlaybackStore(s => {
    if (!active) return -1
    return Math.max(0, Math.floor(Math.max(0, s.durationSec - s.positionSec) + upcomingDurationSec))
  })
  const fallbackSec = totalRemainingSec >= 0 ? totalRemainingSec : Math.max(0, Math.floor(upcomingDurationSec))
  return <div className={className}>{formatRemainingDuration(fallbackSec)}{suffix}</div>
}

interface ThrottledVolumeOptions {
  disabled?: boolean
}

// Coalesces continuous volume drags to at most one IPC `setVolume` per
// animation frame while updating local slider visuals immediately.
export function useThrottledVolumeControl({ disabled = false }: ThrottledVolumeOptions = {}) {
  const volume = usePlaybackStore(s => s.volume)
  const setVolume = useQueueStore(s => s.setVolume)
  const [dragVolume, setDragVolume] = useState<number | null>(null)

  const rafRef = useRef<number | null>(null)
  const pendingVolumeRef = useRef<number | null>(null)
  const lastSentVolumeRef = useRef<number | null>(null)
  const dragSessionRef = useRef(0)

  const cancelPendingRaf = useCallback(() => {
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  useEffect(() => () => {
    cancelPendingRaf()
  }, [cancelPendingRaf])

  const scheduleVolumeIpc = useCallback((nextVolume: number) => {
    pendingVolumeRef.current = nextVolume
    if (rafRef.current != null) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      const pending = pendingVolumeRef.current
      if (pending == null) return
      pendingVolumeRef.current = null
      if (lastSentVolumeRef.current !== null && Math.abs(lastSentVolumeRef.current - pending) < 0.0005) {
        return
      }
      lastSentVolumeRef.current = pending
      void setVolume(pending)
    })
  }, [setVolume])

  const commitFinalVolume = useCallback((finalVolume: number, sessionId: number) => {
    cancelPendingRaf()
    pendingVolumeRef.current = null
    const needsSend = lastSentVolumeRef.current === null || Math.abs(lastSentVolumeRef.current - finalVolume) >= 0.0005
    if (needsSend) {
      lastSentVolumeRef.current = finalVolume
      void setVolume(finalVolume).finally(() => {
        if (dragSessionRef.current === sessionId) setDragVolume(null)
      })
    } else if (dragSessionRef.current === sessionId) {
      setDragVolume(null)
    }
  }, [cancelPendingRaf, setVolume])

  const onMouseDown = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    if (disabled) return
    const rect = e.currentTarget.getBoundingClientRect()
    const clamp = (clientX: number) =>
      rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0

    const sessionId = ++dragSessionRef.current
    lastSentVolumeRef.current = null
    const initial = clamp(e.clientX)
    setDragVolume(initial)
    scheduleVolumeIpc(initial)

    const onMove = (ev: globalThis.MouseEvent) => {
      const next = clamp(ev.clientX)
      setDragVolume(next)
      scheduleVolumeIpc(next)
    }

    const onUp = (ev: globalThis.MouseEvent) => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      commitFinalVolume(clamp(ev.clientX), sessionId)
    }

    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [commitFinalVolume, disabled, scheduleVolumeIpc])

  const pointerFraction = (event: ReactPointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    return bounds.width > 0 ? Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) : 0
  }

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || disabled) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragSessionRef.current += 1
    lastSentVolumeRef.current = null
    const next = pointerFraction(event)
    setDragVolume(next)
    scheduleVolumeIpc(next)
  }, [disabled, scheduleVolumeIpc])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const next = pointerFraction(event)
    setDragVolume(next)
    scheduleVolumeIpc(next)
  }, [disabled, scheduleVolumeIpc])

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    const sessionId = dragSessionRef.current
    if (disabled) {
      cancelPendingRaf()
      pendingVolumeRef.current = null
      setDragVolume(null)
      return
    }
    commitFinalVolume(pointerFraction(event), sessionId)
  }, [cancelPendingRaf, commitFinalVolume, disabled])

  const onPointerCancel = useCallback(() => {
    cancelPendingRaf()
    pendingVolumeRef.current = null
    setDragVolume(null)
  }, [cancelPendingRaf])

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    if (
      event.key !== 'ArrowLeft'
      && event.key !== 'ArrowDown'
      && event.key !== 'ArrowRight'
      && event.key !== 'ArrowUp'
    ) return
    event.preventDefault()
    const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 0.05 : -0.05
    const current = usePlaybackStore.getState().volume
    void setVolume(Math.max(0, Math.min(1, current + direction)))
  }, [disabled, setVolume])

  const displayVolume = dragVolume ?? volume
  const pctStyle = { '--pct': `${displayVolume * 100}%` } as CSSProperties

  return {
    displayVolume,
    pctStyle,
    onMouseDown,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onKeyDown,
  }
}
