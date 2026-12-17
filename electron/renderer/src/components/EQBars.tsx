import { memo, useEffect, useRef, type CSSProperties } from 'react'
import { binsToBands, subscribeFft } from '@renderer/utils/fft'
import { usePlaybackStore } from '@renderer/stores/playbackStore'
import { isQuantizedTableBars, readTableBarValue, usePlaybackTableBars } from '@renderer/utils/playbackTableBars'
import { startCappedRafLoop, type CappedRafHandle } from '@renderer/utils/rafLoop'

const BAR_COUNT = 5
const FLOOR = 0.14
const DISPLAY_GAIN = 2.8
const ATTACK = 0.58
const RELEASE = 0.24
// Once the bars have settled this close to their target while paused, there's
// nothing left to animate, so the loop parks itself until new audio or a scrub.
const CONVERGE_EPS = 0.002
// Skip a transform write when the scale barely moved (≈0.4% of full height),
// so a near-idle feed doesn't churn DOM style writes every frame.
const SCALE_EPSILON = 0.004

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function toDisplayScale(value: number): number {
  return clampUnit(Math.sqrt(clampUnit(value) * DISPLAY_GAIN))
}

function nowMs(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now()
}

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

// 5 mini bars that pulse with the actual audio of the playing track. They map
// directly onto low / low-mid / mid / high-mid / high bands from the 64-bin FFT.
export const EQBars = memo(function EQBars({ style, active = true }: { style?: CSSProperties; active?: boolean }) {
  const currentTrack = usePlaybackStore(s => s.currentTrack)
  const status = usePlaybackStore(s => s.status)
  const tableBars = usePlaybackTableBars(active ? currentTrack : null)
  const currentTrackKey = currentTrack?.id ?? null
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const barRefs = useRef<Array<HTMLElement | null>>([])
  const bandBuffer = useRef(new Float32Array(BAR_COUNT))
  const target = useRef<number[]>(new Array(BAR_COUNT).fill(0.3))
  const current = useRef<number[]>(new Array(BAR_COUNT).fill(0.3))
  const lastScaleRef = useRef<number[]>(new Array(BAR_COUNT).fill(-1))
  const positionRef = useRef(usePlaybackStore.getState().positionSec)
  const durationRef = useRef(usePlaybackStore.getState().durationSec)
  const positionUpdatedAtRef = useRef(nowMs())
  const onPausedScrubRef = useRef<(() => void) | null>(null)

  // Mirror positionSec and durationSec via store subscription into refs so
  // 4 Hz progress updates cause zero React re-renders.
  useEffect(() => {
    const initial = usePlaybackStore.getState()
    positionRef.current = initial.positionSec
    durationRef.current = initial.durationSec
    positionUpdatedAtRef.current = nowMs()

    return usePlaybackStore.subscribe((state, prev) => {
      if (state.durationSec !== prev.durationSec) {
        durationRef.current = state.durationSec
      }
      if (state.positionSec !== prev.positionSec) {
        positionRef.current = state.positionSec
        positionUpdatedAtRef.current = nowMs()
        if (state.status !== 'playing') {
          onPausedScrubRef.current?.()
        }
      }
    })
  }, [])

  useEffect(() => {
    positionUpdatedAtRef.current = nowMs()
  }, [status])

  useEffect(() => {
    positionRef.current = 0
    positionUpdatedAtRef.current = nowMs()
  }, [currentTrackKey])

  useEffect(() => {
    const setAnimatingAttr = (animating: boolean) => {
      if (rootRef.current) {
        rootRef.current.dataset.animating = animating ? 'true' : 'false'
      }
    }

    if (!active) {
      onPausedScrubRef.current = null
      setAnimatingAttr(false)
      target.current.fill(FLOOR)
      current.current.fill(FLOOR)
      for (let i = 0; i < BAR_COUNT; i++) {
        const el = barRefs.current[i]
        if (el) el.style.transform = `scaleY(${FLOOR})`
        lastScaleRef.current[i] = FLOOR
      }
      return
    }

    const cached =
      tableBars &&
      tableBars.complete &&
      tableBars.fps === 60 &&
      tableBars.bands >= BAR_COUNT &&
      tableBars.frames > 0 &&
      tableBars.values.length >= tableBars.frames * tableBars.bands
        ? tableBars
        : null

    let running = false
    let handle: CappedRafHandle | null = null

    const stop = () => {
      running = false
      handle?.stop()
      handle = null
      setAnimatingAttr(false)
    }

    const sampleCachedTargets = (playingNow: boolean) => {
      if (!cached) return
      const now = nowMs()
      const duration = durationRef.current > 0 ? durationRef.current : cached.durationSec
      const elapsed = playingNow ? (now - positionUpdatedAtRef.current) / 1000 : 0
      const position = duration > 0
        ? Math.max(0, Math.min(duration, positionRef.current + elapsed))
        : 0
      const frameFloat = position * cached.fps
      const frameA = Math.max(0, Math.min(cached.frames - 1, Math.floor(frameFloat)))
      const frameB = Math.min(cached.frames - 1, frameA + 1)
      const mix = Math.max(0, Math.min(1, frameFloat - frameA))
      const offsetA = frameA * cached.bands
      const offsetB = frameB * cached.bands
      const values = cached.values
      const quantized = isQuantizedTableBars(cached)
      for (let i = 0; i < BAR_COUNT; i++) {
        const a = readTableBarValue(values, offsetA + i, quantized)
        const b = offsetB + i < values.length ? readTableBarValue(values, offsetB + i, quantized) : a
        target.current[i] = a + (b - a) * mix
      }
    }

    const snapToTarget = () => {
      for (let i = 0; i < BAR_COUNT; i++) {
        current.current[i] = target.current[i]
        const el = barRefs.current[i]
        if (el) {
          const scale = Math.max(FLOOR, Math.min(1, target.current[i]))
          if (Math.abs(scale - lastScaleRef.current[i]) >= SCALE_EPSILON || lastScaleRef.current[i] < 0) {
            lastScaleRef.current[i] = scale
            el.style.transform = `scaleY(${scale})`
          }
        }
      }
    }

    const tick = () => {
      if (!isDocumentVisible()) {
        stop()
        return
      }

      if (cached) {
        sampleCachedTargets(status === 'playing')
      }

      let maxDiff = 0
      for (let i = 0; i < BAR_COUNT; i++) {
        const diff = target.current[i] - current.current[i]
        const adiff = Math.abs(diff)
        if (adiff > maxDiff) maxDiff = adiff
        const weight = diff > 0 ? ATTACK : RELEASE
        const next = current.current[i] + diff * weight
        current.current[i] = next
        const el = barRefs.current[i]
        if (el) {
          const scale = Math.max(FLOOR, Math.min(1, next))
          if (Math.abs(scale - lastScaleRef.current[i]) >= SCALE_EPSILON) {
            lastScaleRef.current[i] = scale
            el.style.transform = `scaleY(${scale})`
          }
        }
      }

      // Paused (both live FFT and cached tableBars): once the bars settle on
      // their resting/scrubbed target, snap cleanly and park the rAF loop so
      // zero frames run while paused.
      if (status !== 'playing' && maxDiff < CONVERGE_EPS) {
        snapToTarget()
        stop()
      }
    }

    const start = () => {
      if (running || !isDocumentVisible()) return
      running = true
      setAnimatingAttr(true)
      // Force a write on the first frame even if the value didn't change.
      lastScaleRef.current.fill(-1)
      handle = startCappedRafLoop(tick)
    }

    // When paused with cached tableBars, update bar heights on scrub without
    // keeping a 60 FPS loop running while idle.
    onPausedScrubRef.current = cached
      ? () => {
          if (!isDocumentVisible()) return
          sampleCachedTargets(false)
          snapToTarget()
        }
      : null

    const onVisibilityChange = () => {
      if (!isDocumentVisible()) {
        stop()
      } else if (status === 'playing') {
        start()
      } else if (cached) {
        sampleCachedTargets(false)
        snapToTarget()
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    const stopFft = cached ? null : subscribeFft(bins => {
      const bands = binsToBands(bins, BAR_COUNT, bandBuffer.current)
      for (let i = 0; i < BAR_COUNT; i++) target.current[i] = toDisplayScale(bands[i] ?? 0)
      if (!running && status === 'playing' && isDocumentVisible()) start()
    }, 'mini')

    if (status === 'playing') {
      start()
    } else {
      if (cached) sampleCachedTargets(false)
      else target.current.fill(FLOOR)
      snapToTarget()
    }

    return () => {
      onPausedScrubRef.current = null
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (stopFft) stopFft()
      stop()
    }
  }, [active, tableBars, status])

  return (
    <span ref={rootRef} className="eq-bars" style={style}>
      {Array.from({ length: BAR_COUNT }, (_, i) => (
        <i
          key={i}
          ref={el => {
            barRefs.current[i] = el
          }}
        />
      ))}
    </span>
  )
})
