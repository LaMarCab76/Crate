import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { usePlaybackStore } from '@renderer/stores/playbackStore'
import { binsToBands, getLatestFft, subscribeFftDemand } from '@renderer/utils/fft'
import { startCappedRafLoop } from '@renderer/utils/rafLoop'
import { FULL_VIZ_SEGMENTS } from '@renderer/constants/visualizer'
import { EQ_BAND_LABELS } from '@shared/constants/equalizer'

// Symmetric EMA weight on the previous value — higher = smoother bars.
const EMA_ALPHA = 0.88
// Suppress repaints when the smoothed lit value barely moves (≈ 0.25% of one
// segment), so an idle FFT doesn't repaint every frame.
const LIT_EPSILON = 0.03
// Boost applied inside the sqrt display curve so that typical FFT values
// (0.05–0.20) map to a visible bar height rather than near-zero.
const FFT_DISPLAY_GAIN = 2.2
// Mini/bar: fixed columns per EQ frequency, aligned with the EQ labels so the
// sidebar and collapsed-player visualizers keep a familiar 25 Hz → 16 kHz layout.
const MINI_BAND_COUNT = EQ_BAND_LABELS.length
const MINI_SEGMENTS = 12
// LED pitch (segment + its 2px gap) of the 12 LEDs at the player card's base
// height. When the card gives the visualizer more room it adds LEDs at this
// pitch instead of stretching the ones it has.
const MINI_SEGMENT_PITCH_PX = 4.75
const MINI_SEGMENTS_MAX = 18 // the player card grows the visualizer by up to 30%
const BAR_SEGMENTS = 5
// Full: a richer spectrum that sizes itself to the available width. Compact
// uses the same live FFT feed but fewer steps/columns for the lyrics combo view.
const FULL_SEGMENTS = FULL_VIZ_SEGMENTS
const COMPACT_SEGMENTS = 12
const FULL_MIN_BANDS = 12
const FULL_MAX_BANDS = 48 // ≤ FFT_BINS_OUT (64) emitted by the engine
const FULL_PX_PER_BAND = 26
const COMPACT_MIN_BANDS = 10
const COMPACT_MAX_BANDS = 32
const COMPACT_PX_PER_BAND = 24
const BAND_CLIP_GAP_PX = 5
const SEGMENT_GAP_PX = 2
const SEGMENT_RADIUS_PX = 1.5

// The engine downsamples a 1024-bin FFT to 64 log-spaced output bins
// (FFT_BINS_OUT) over output bin i → raw bin floor(1023^(i/63)). Raw bin r maps
// to freq r·sampleRate/2048, so the visible axis runs log from sampleRate/2048
// up to ≈ Nyquist. These constants let us place frequency ticks at the matching
// x position regardless of the dynamic column count.
const FFT_RAW_BINS = 1024
const FREQ_AXIS_DENOM = Math.log(FFT_RAW_BINS - 1)
const FREQ_TICKS_HZ = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500,
  630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000,
  10000, 12500, 16000, 20000,
]
const COMPACT_FREQ_TICKS_HZ = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]

// Rough dB ticks for the left axis. The display curve is sqrt(amp·gain), so
// these are approximations rather than calibrated levels — they're meant to
// give the eye a feel for relative loudness, not a meter-grade reading.
const DB_TICKS = [
  { label: '0', y: 6 },
  { label: '-6', y: 28 },
  { label: '-12', y: 52 },
  { label: '-24', y: 80 },
] as const

type RgbaColor = [number, number, number, number]

interface SpectrumTheme {
  bandGap: number
  clipHeight: number
  trackPad: number
  trackRadius: number
  trackBg: string
  trackBgVisible: boolean
  hasTrackInset: boolean
  trackBorderColor: string
  clipColor: RgbaColor
  segLow: RgbaColor
  segHigh: RgbaColor
  isGradient: boolean
}

const DEFAULT_THEME: SpectrumTheme = {
  bandGap: 4,
  clipHeight: 4,
  trackPad: 2,
  trackRadius: 4,
  trackBg: 'rgba(255, 255, 255, 0.04)',
  trackBgVisible: true,
  hasTrackInset: true,
  trackBorderColor: 'rgba(0, 0, 0, 0.25)',
  clipColor: [255, 69, 58, 1],
  segLow: [180, 180, 190, 1],
  segHigh: [180, 180, 190, 1],
  isGradient: false,
}

let colorProbeCtx: CanvasRenderingContext2D | null | undefined

function getColorProbeCtx(): CanvasRenderingContext2D | null {
  if (colorProbeCtx !== undefined) return colorProbeCtx
  if (typeof document === 'undefined') {
    colorProbeCtx = null
    return null
  }
  const c = document.createElement('canvas')
  c.width = 1
  c.height = 1
  colorProbeCtx = c.getContext('2d', { willReadFrequently: true })
  return colorProbeCtx
}

function parseCssColorToRgba(cssColor: string, fallback: RgbaColor): RgbaColor {
  if (!cssColor || cssColor === 'transparent' || cssColor === 'rgba(0, 0, 0, 0)') {
    return [0, 0, 0, 0]
  }
  const rgbMatch = cssColor.match(
    /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i,
  )
  if (rgbMatch) {
    const r = Number(rgbMatch[1])
    const g = Number(rgbMatch[2])
    const b = Number(rgbMatch[3])
    const rawA = rgbMatch[4]
    const a = rawA == null
      ? 1
      : rawA.endsWith('%')
        ? Number.parseFloat(rawA) / 100
        : Number(rawA)
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
      return [Math.round(r), Math.round(g), Math.round(b), Math.max(0, Math.min(1, a))]
    }
  }

  const ctx = getColorProbeCtx()
  if (!ctx) return fallback
  try {
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = cssColor
    ctx.fillRect(0, 0, 1, 1)
    const data = ctx.getImageData(0, 0, 1, 1).data
    return [data[0], data[1], data[2], data[3] / 255]
  } catch {
    return fallback
  }
}

function rgbaCss(color: RgbaColor, alphaScale: number): string {
  const a = Math.max(0, Math.min(1, color[3] * alphaScale))
  return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${a.toFixed(3)})`
}

function lerpColor(a: RgbaColor, b: RgbaColor, t: number): RgbaColor {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
    a[3] + (b[3] - a[3]) * t,
  ]
}

function addRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  if (r > 0 && w >= 2 && h >= 2 && typeof ctx.roundRect === 'function') {
    const clampedR = Math.min(r, w * 0.5, h * 0.5)
    ctx.roundRect(x, y, w, h, clampedR)
  } else {
    ctx.rect(x, y, w, h)
  }
}

function freqTickLabel(hz: number): string {
  if (hz >= 1000) {
    return `${Number.parseFloat((hz / 1000).toFixed(2))}kHz`
  }
  return `${hz}Hz`
}

function freqX(hz: number, sampleRate: number): number {
  const fMin = sampleRate / (2 * FFT_RAW_BINS)
  return Math.log(hz / fMin) / FREQ_AXIS_DENOM
}

interface Props {
  // 'mini' — fixed-width sidebar strip with frequency labels.
  // 'bar'  — horizontal collapsed-player strip with five LED steps.
  // 'full' — fullscreen spectrum with a width-driven dynamic column count
  //          and a dense log frequency axis.
  // 'compact' — shorter fullscreen spectrum shown under side lyrics.
  mode?: 'mini' | 'bar' | 'full' | 'compact'
  // Active means the owning surface is intentionally visible. The component
  // also verifies viewport intersection before demanding FFT frames.
  active?: boolean
  // Fullscreen modes only: force exactly this many columns instead of deriving
  // the count from the available width. Used by the EQ surface to align the
  // spectrum bars 1:1 with the EQ bands. Clamped to the engine's column range.
  columns?: number
}

// Single high-DPI <canvas> LED spectrum visualizer. Replaces ~1,488 DOM nodes
// and per-frame CSS color-mix() recalculations with batched Canvas 2D draws
// while reading exact theme/tint colors from CSS custom properties on mount
// and theme/artwork changes.
export function SpectrumVisualizer({ mode = 'mini', active = true, columns }: Props) {
  const playbackStatus = usePlaybackStore(s => s.status)
  const sampleRate = usePlaybackStore(s => s.streamInfo?.freq) ?? 44100
  const [windowVisible, setWindowVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  )
  const [elementVisible, setElementVisible] = useState(() =>
    typeof IntersectionObserver === 'undefined',
  )

  const isFull = mode === 'full'
  const isCompact = mode === 'compact'
  const isFullscreenSpectrum = isFull || isCompact
  const isBar = mode === 'bar'
  const isMini = !isFullscreenSpectrum && !isBar
  const [miniSegments, setMiniSegments] = useState(MINI_SEGMENTS)
  const segmentCount = isFull ? FULL_SEGMENTS : isCompact ? COMPACT_SEGMENTS : isBar ? BAR_SEGMENTS : miniSegments

  const rootRef = useRef<HTMLDivElement>(null)
  const bandsRef = useRef<HTMLDivElement>(null)
  const canvasWrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const clipProbeRef = useRef<HTMLDivElement>(null)
  const trackProbeRef = useRef<HTMLDivElement>(null)
  const segLowProbeRef = useRef<HTMLDivElement>(null)
  const segHighProbeRef = useRef<HTMLDivElement>(null)

  const [bandCount, setBandCount] = useState(() => {
    // Honor a forced fullscreen column count on the very first paint so the EQ
    // surface doesn't flash FULL_MIN_BANDS bars before the effect corrects it.
    if (isFullscreenSpectrum && columns != null) {
      return Math.max(1, Math.min(FULL_MAX_BANDS, Math.round(columns)))
    }
    return isFull ? FULL_MIN_BANDS : isCompact ? COMPACT_MIN_BANDS : MINI_BAND_COUNT
  })

  const bandCountRef = useRef(bandCount)
  bandCountRef.current = bandCount
  const segmentCountRef = useRef(segmentCount)
  segmentCountRef.current = segmentCount

  const smoothedRef = useRef<Float32Array>(new Float32Array(bandCount))
  const bandScratchRef = useRef<Float32Array>(new Float32Array(bandCount))
  const lastLitRef = useRef<Float32Array>(new Float32Array(bandCount))
  const canvasSizeRef = useRef<{ width: number; height: number; dpr: number }>({ width: 0, height: 0, dpr: 1 })
  const themeRef = useRef<SpectrumTheme>(DEFAULT_THEME)
  const segmentColorsRef = useRef<RgbaColor[]>([])

  const rebuildSegmentPalette = useCallback(() => {
    const theme = themeRef.current
    const segs = segmentCountRef.current
    const palette: RgbaColor[] = new Array(segs)
    for (let idx = 0; idx < segs; idx++) {
      palette[idx] = theme.isGradient && segs > 0
        ? lerpColor(theme.segLow, theme.segHigh, idx / segs)
        : theme.segLow
    }
    segmentColorsRef.current = palette
  }, [])

  const drawSpectrum = useCallback((litValues: Float32Array) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const { width, height, dpr } = canvasSizeRef.current
    if (width <= 0 || height <= 0) return

    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const targetW = Math.max(1, Math.round(width * dpr))
    const targetH = Math.max(1, Math.round(height * dpr))
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    const n = bandCountRef.current
    const segs = segmentCountRef.current
    if (n <= 0 || segs <= 0) return

    const theme = themeRef.current
    if (segmentColorsRef.current.length !== segs) rebuildSegmentPalette()
    const palette = segmentColorsRef.current

    const bandGap = theme.bandGap
    const colW = (width - bandGap * Math.max(0, n - 1)) / n
    if (colW <= 0.5) return

    const clipH = theme.clipHeight
    const trackY = clipH + BAND_CLIP_GAP_PX
    const trackH = Math.max(0, height - trackY)
    const pad = theme.trackPad
    const innerW = Math.max(1, colW - pad * 2)
    const innerH = Math.max(0, trackH - pad * 2)
    const segH = (innerH - SEGMENT_GAP_PX * Math.max(0, segs - 1)) / segs
    if (segH <= 0.25) return

    // 1. Track backgrounds & subtle recessed hairlines (batched into 1 path).
    if (theme.trackBgVisible && trackH > 0) {
      ctx.beginPath()
      for (let i = 0; i < n; i++) {
        const x = i * (colW + bandGap)
        addRoundedRect(ctx, x, trackY, colW, trackH, theme.trackRadius)
      }
      ctx.fillStyle = theme.trackBg
      ctx.fill()
      if (theme.hasTrackInset) {
        ctx.strokeStyle = theme.trackBorderColor
        ctx.lineWidth = 0.75
        ctx.stroke()
      }
    }

    // 2. Clip LEDs above each band. Batch resting clip LEDs together.
    let hasRestingClip = false
    ctx.beginPath()
    for (let i = 0; i < n; i++) {
      const lit = i < litValues.length ? litValues[i] : 0
      const clipLevel = Math.max(0, Math.min(1, lit - (segs - 1)))
      if (clipLevel <= 0.001) {
        hasRestingClip = true
        addRoundedRect(ctx, i * (colW + bandGap), 0, colW, clipH, SEGMENT_RADIUS_PX)
      }
    }
    if (hasRestingClip) {
      ctx.fillStyle = rgbaCss(theme.clipColor, 0.08)
      ctx.fill()
    }
    for (let i = 0; i < n; i++) {
      const lit = i < litValues.length ? litValues[i] : 0
      const clipLevel = Math.max(0, Math.min(1, lit - (segs - 1)))
      if (clipLevel > 0.001) {
        ctx.beginPath()
        addRoundedRect(ctx, i * (colW + bandGap), 0, colW, clipH, SEGMENT_RADIUS_PX)
        ctx.fillStyle = rgbaCss(theme.clipColor, 0.08 + 0.92 * clipLevel)
        ctx.fill()
      }
    }

    // 3. LED segments. Batch unlit and fully-lit segments to minimize Canvas
    //    fill() calls per frame while drawing frontier partial segments cleanly.
    const innerY = trackY + pad
    const segStep = segH + SEGMENT_GAP_PX

    if (!theme.isGradient) {
      const baseColor = palette[0] ?? theme.segLow
      // Batch all unlit segments in a single path.
      let hasUnlit = false
      ctx.beginPath()
      for (let i = 0; i < n; i++) {
        const lit = i < litValues.length ? litValues[i] : 0
        const firstUnlit = Math.max(0, Math.ceil(lit))
        const x = i * (colW + bandGap) + pad
        for (let idx = firstUnlit; idx < segs; idx++) {
          hasUnlit = true
          const row = segs - 1 - idx
          addRoundedRect(ctx, x, innerY + row * segStep, innerW, segH, SEGMENT_RADIUS_PX)
        }
      }
      if (hasUnlit) {
        ctx.fillStyle = rgbaCss(baseColor, 0.07)
        ctx.fill()
      }

      // Batch all fully-lit segments in a single path.
      let hasFull = false
      ctx.beginPath()
      for (let i = 0; i < n; i++) {
        const lit = i < litValues.length ? litValues[i] : 0
        const fullCount = Math.min(segs, Math.floor(lit))
        const x = i * (colW + bandGap) + pad
        for (let idx = 0; idx < fullCount; idx++) {
          hasFull = true
          const row = segs - 1 - idx
          addRoundedRect(ctx, x, innerY + row * segStep, innerW, segH, SEGMENT_RADIUS_PX)
        }
      }
      if (hasFull) {
        ctx.fillStyle = rgbaCss(baseColor, 1)
        ctx.fill()
      }

      // Frontier (partially lit) segment — at most one per column.
      for (let i = 0; i < n; i++) {
        const lit = i < litValues.length ? litValues[i] : 0
        const idx = Math.floor(lit)
        const frac = lit - idx
        if (idx >= 0 && idx < segs && frac > 0.001) {
          const x = i * (colW + bandGap) + pad
          const row = segs - 1 - idx
          ctx.beginPath()
          addRoundedRect(ctx, x, innerY + row * segStep, innerW, segH, SEGMENT_RADIUS_PX)
          ctx.fillStyle = rgbaCss(baseColor, 0.07 + 0.93 * frac)
          ctx.fill()
        }
      }
    } else {
      // Gradient mode (.pb-sheet-viz): batch across columns per segment row.
      for (let idx = 0; idx < segs; idx++) {
        const color = palette[idx] ?? theme.segLow
        const row = segs - 1 - idx
        const y = innerY + row * segStep

        let hasUnlit = false
        ctx.beginPath()
        for (let i = 0; i < n; i++) {
          const lit = i < litValues.length ? litValues[i] : 0
          if (lit <= idx) {
            hasUnlit = true
            addRoundedRect(ctx, i * (colW + bandGap) + pad, y, innerW, segH, SEGMENT_RADIUS_PX)
          }
        }
        if (hasUnlit) {
          ctx.fillStyle = rgbaCss(color, 0.07)
          ctx.fill()
        }

        let hasFull = false
        ctx.beginPath()
        for (let i = 0; i < n; i++) {
          const lit = i < litValues.length ? litValues[i] : 0
          if (lit >= idx + 1) {
            hasFull = true
            addRoundedRect(ctx, i * (colW + bandGap) + pad, y, innerW, segH, SEGMENT_RADIUS_PX)
          }
        }
        if (hasFull) {
          ctx.fillStyle = rgbaCss(color, 1)
          ctx.fill()
        }

        for (let i = 0; i < n; i++) {
          const lit = i < litValues.length ? litValues[i] : 0
          if (lit > idx && lit < idx + 1) {
            ctx.beginPath()
            addRoundedRect(ctx, i * (colW + bandGap) + pad, y, innerW, segH, SEGMENT_RADIUS_PX)
            ctx.fillStyle = rgbaCss(color, 0.07 + 0.93 * (lit - idx))
            ctx.fill()
          }
        }
      }
    }
  }, [rebuildSegmentPalette])

  const sampleTheme = useCallback(() => {
    const bandsEl = bandsRef.current
    const clipEl = clipProbeRef.current
    const trackEl = trackProbeRef.current
    const segLowEl = segLowProbeRef.current
    const segHighEl = segHighProbeRef.current
    if (!bandsEl || !clipEl || !trackEl || !segLowEl || !segHighEl) return

    const bandsStyle = window.getComputedStyle(bandsEl)
    const clipStyle = window.getComputedStyle(clipEl)
    const trackStyle = window.getComputedStyle(trackEl)
    const segLowStyle = window.getComputedStyle(segLowEl)
    const segHighStyle = window.getComputedStyle(segHighEl)

    const bandGap = Number.parseFloat(bandsStyle.columnGap || bandsStyle.gap || '')
    const clipHeight = Number.parseFloat(clipStyle.height || '')
    const trackPad = Number.parseFloat(trackStyle.paddingTop || '')
    const trackRadius = Number.parseFloat(trackStyle.borderTopLeftRadius || '')
    const trackBgRgba = parseCssColorToRgba(trackStyle.backgroundColor, [255, 255, 255, 0.04])
    const hasTrackInset = Boolean(trackStyle.boxShadow && trackStyle.boxShadow !== 'none')
    const rootStyle = rootRef.current ? window.getComputedStyle(rootRef.current) : null
    const hairline = rootStyle?.getPropertyValue('--gl-hairline').trim()
    const trackBorderColor = hairline
      ? rgbaCss(parseCssColorToRgba(hairline, [0, 0, 0, 0.25]), 1)
      : 'rgba(0, 0, 0, 0.25)'

    const clipColor = parseCssColorToRgba(clipStyle.backgroundColor, DEFAULT_THEME.clipColor)
    const segLow = parseCssColorToRgba(segLowStyle.backgroundColor, DEFAULT_THEME.segLow)
    const segHigh = parseCssColorToRgba(segHighStyle.backgroundColor, segLow)
    const isGradient =
      Math.abs(segLow[0] - segHigh[0]) > 2
      || Math.abs(segLow[1] - segHigh[1]) > 2
      || Math.abs(segLow[2] - segHigh[2]) > 2
      || Math.abs(segLow[3] - segHigh[3]) > 0.03

    const resolvedGap = Number.isFinite(bandGap)
      ? bandGap
      : isFull ? 7 : isCompact ? 4 : 3

    themeRef.current = {
      bandGap: resolvedGap,
      clipHeight: Number.isFinite(clipHeight) && clipHeight > 0 ? clipHeight : (isFull ? 6 : isCompact ? 3 : 4),
      trackPad: Number.isFinite(trackPad) ? trackPad : 2,
      trackRadius: Number.isFinite(trackRadius) ? trackRadius : 4,
      trackBg: rgbaCss(trackBgRgba, 1),
      trackBgVisible: trackBgRgba[3] > 0.002,
      hasTrackInset,
      trackBorderColor,
      clipColor,
      segLow,
      segHigh,
      isGradient,
    }
    bandsEl.style.setProperty('--spectrum-col-gap', `${resolvedGap}px`)
    rebuildSegmentPalette()
    drawSpectrum(lastLitRef.current)
  }, [drawSpectrum, isCompact, isFull, rebuildSegmentPalette])

  const isElementRectVisible = () => {
    const el = rootRef.current
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return (
      rect.width > 0
      && rect.height > 0
      && rect.bottom > 0
      && rect.top < (window.innerHeight || 0)
      && rect.right > 0
      && rect.left < (window.innerWidth || 0)
    )
  }

  // Frequency-axis ticks placed at their log position. x is a fraction of the
  // bands area, which aligns with the matching column center.
  const freqTicks = useMemo(() => {
    if (!isFullscreenSpectrum) return []
    const ticks = isCompact ? COMPACT_FREQ_TICKS_HZ : FREQ_TICKS_HZ
    return ticks
      .map(hz => ({ hz, x: freqX(hz, sampleRate) }))
      .filter(t => t.x >= 0 && t.x <= 1)
  }, [isCompact, isFullscreenSpectrum, sampleRate])

  // Observe theme/tint attribute mutations so canvas colors stay synced with
  // dark/light mode, accent color, interface switch, and album artwork tint.
  useEffect(() => {
    sampleTheme()
    if (typeof MutationObserver === 'undefined') return

    let frame = 0
    const scheduleResample = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        sampleTheme()
      })
    }

    const observer = new MutationObserver(scheduleResample)
    const targets = new Set<Element>()
    if (document.documentElement) targets.add(document.documentElement)
    if (document.body) targets.add(document.body)
    const winEl = rootRef.current?.closest('.window')
    if (winEl) targets.add(winEl)
    const npFullEl = rootRef.current?.closest('.np-full')
    if (npFullEl) targets.add(npFullEl)

    for (const target of targets) {
      observer.observe(target, { attributes: true, attributeFilter: ['class', 'style', 'data-interface'] })
    }

    return () => {
      observer.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [mode, sampleTheme])

  // Track canvas container dimensions, dynamic column count (full/compact),
  // and dynamic segment count (mini) in a single ResizeObserver.
  useEffect(() => {
    if (!isFullscreenSpectrum) {
      setBandCount(MINI_BAND_COUNT)
    } else if (columns != null) {
      const n = Math.max(1, Math.min(FULL_MAX_BANDS, Math.round(columns)))
      setBandCount(prev => (prev === n ? prev : n))
    }

    const wrap = canvasWrapRef.current
    if (!wrap || typeof ResizeObserver === 'undefined') return

    const syncGeometry = () => {
      const w = wrap.clientWidth
      const h = wrap.clientHeight
      if (w <= 0 || h <= 0) return

      const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
      canvasSizeRef.current = { width: w, height: h, dpr }

      if (isFullscreenSpectrum && columns == null) {
        const minBands = isCompact ? COMPACT_MIN_BANDS : FULL_MIN_BANDS
        const maxBands = isCompact ? COMPACT_MAX_BANDS : FULL_MAX_BANDS
        const pxPerBand = isCompact ? COMPACT_PX_PER_BAND : FULL_PX_PER_BAND
        const n = Math.max(minBands, Math.min(maxBands, Math.round(w / pxPerBand)))
        setBandCount(prev => (prev === n ? prev : n))
      }

      if (isMini) {
        const trackH = h - themeRef.current.clipHeight - BAND_CLIP_GAP_PX
        const ledSpace = trackH - themeRef.current.trackPad * 2
        if (ledSpace > 0) {
          const n = Math.max(
            MINI_SEGMENTS,
            Math.min(MINI_SEGMENTS_MAX, Math.floor((ledSpace + 2) / MINI_SEGMENT_PITCH_PX)),
          )
          setMiniSegments(prev => (prev === n ? prev : n))
        }
      }

      drawSpectrum(lastLitRef.current)
    }

    syncGeometry()
    const ro = new ResizeObserver(syncGeometry)
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [columns, drawSpectrum, isCompact, isFullscreenSpectrum, isMini])

  useEffect(() => {
    rebuildSegmentPalette()
    drawSpectrum(lastLitRef.current)
  }, [bandCount, drawSpectrum, rebuildSegmentPalette, segmentCount])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const syncVisible = () => setWindowVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', syncVisible)
    return () => document.removeEventListener('visibilitychange', syncVisible)
  }, [])

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setElementVisible(true)
      return
    }

    const el = rootRef.current
    if (!el) return
    if (isElementRectVisible()) setElementVisible(true)

    const observer = new IntersectionObserver(entries => {
      const entry = entries[0]
      setElementVisible(Boolean(entry?.isIntersecting && entry.intersectionRatio > 0))
    })
    observer.observe(el)

    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!active || playbackStatus !== 'playing' || elementVisible) return

    let frame = 0
    let attempts = 0
    const maxAttempts = 8

    const checkRect = () => {
      if (isElementRectVisible()) {
        setElementVisible(true)
        return
      }

      attempts += 1
      if (attempts >= maxAttempts || !active || playbackStatus !== 'playing') return
      frame = window.requestAnimationFrame(checkRect)
    }

    frame = window.requestAnimationFrame(checkRect)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [active, elementVisible, playbackStatus])

  useEffect(() => {
    const shouldAnimate = active && playbackStatus === 'playing' && windowVisible && elementVisible
    if (!shouldAnimate) {
      smoothedRef.current.fill(0)
      lastLitRef.current.fill(0)
      drawSpectrum(lastLitRef.current)
      return
    }

    // Demand only the FFT cadence this visualizer mode needs ('mini' for
    // sidebar/bar strips, 'full' -> 'screen' for fullscreen/sheet/EQ).
    const demandMode = isFullscreenSpectrum ? 'full' : 'mini'
    const stopDemand = subscribeFftDemand(demandMode)
    // Force a paint on the first frame even if values start at 0.
    lastLitRef.current.fill(-1)

    const tick = () => {
      const n = bandCountRef.current
      const segs = segmentCountRef.current
      // The column count can change between frames (full-mode resize); resize
      // the scratch/state buffers to match before sampling.
      if (smoothedRef.current.length !== n) {
        smoothedRef.current = new Float32Array(n)
        bandScratchRef.current = new Float32Array(n)
        lastLitRef.current = new Float32Array(n).fill(-1)
      }
      const targets = binsToBands(getLatestFft(), n, bandScratchRef.current)
      const smoothed = smoothedRef.current
      const lastLit = lastLitRef.current
      let dirty = false
      for (let i = 0; i < n; i++) {
        smoothed[i] = smoothed[i] * EMA_ALPHA + targets[i] * (1 - EMA_ALPHA)
        const lit = Math.max(
          0,
          Math.min(segs, Math.sqrt(smoothed[i] * FFT_DISPLAY_GAIN) * segs),
        )
        if (Math.abs(lit - lastLit[i]) >= LIT_EPSILON) {
          lastLit[i] = lit
          dirty = true
        }
      }
      if (dirty) drawSpectrum(lastLit)
    }

    // Cap at 60 FPS: the engine never emits FFT faster than that, so a higher
    // refresh rate (ProMotion) would just repeat work for no visible gain.
    const handle = startCappedRafLoop(tick)
    return () => {
      stopDemand()
      handle.stop()
    }
  }, [active, drawSpectrum, playbackStatus, windowVisible, elementVisible, isFullscreenSpectrum])

  return (
    <div
      ref={rootRef}
      className={`spectrum-viz ${isFull ? 'full' : isCompact ? 'compact' : isBar ? 'bar' : 'mini'}`}
      style={{ '--seg': segmentCount } as CSSProperties}
    >
      <div className="spectrum-body">
        <div className="spectrum-plot">
          {isFullscreenSpectrum && (
            <div className="spectrum-db-axis" aria-hidden="true">
              {DB_TICKS.map(t => (
                <span key={t.label} style={{ top: `${t.y}%` }}>{t.label}</span>
              ))}
            </div>
          )}
          <div className="spectrum-bands spectrum-bands-canvas" ref={bandsRef}>
            <div className="spectrum-canvas-wrap" ref={canvasWrapRef}>
              <canvas ref={canvasRef} className="spectrum-canvas" aria-hidden="true" />
            </div>
            {!isFullscreenSpectrum && (
              <div className="spectrum-hz-row" aria-hidden="true">
                {Array.from({ length: bandCount }, (_, i) => {
                  // Mini keeps frequency labels but shows only every other one so
                  // they don't crowd; full mode uses the dedicated axis below.
                  const label = !isBar && i % 2 === 0 ? EQ_BAND_LABELS[i] : null
                  return <div key={i} className="spectrum-hz">{label ?? ' '}</div>
                })}
              </div>
            )}
            <div className="spectrum-style-probe" aria-hidden="true">
              <div ref={clipProbeRef} className="spectrum-clip" style={{ '--lit': 999, '--seg': 1 } as CSSProperties} />
              <div ref={trackProbeRef} className="spectrum-band-track">
                <div ref={segLowProbeRef} className="spectrum-segment" style={{ '--lit': 999, '--idx': 0, '--seg': 1 } as CSSProperties} />
                <div ref={segHighProbeRef} className="spectrum-segment" style={{ '--lit': 999, '--idx': 1, '--seg': 1 } as CSSProperties} />
              </div>
            </div>
          </div>
        </div>
        {isFullscreenSpectrum && (
          <div className="spectrum-freq-row" aria-hidden="true">
            <div className="spectrum-freq">
              {freqTicks.map((t, i) => (
                <span
                  key={t.hz}
                  style={{
                    left: `${t.x * 100}%`,
                    '--tick-row': isCompact ? 0 : i % 2,
                  } as CSSProperties}
                >
                  {freqTickLabel(t.hz)}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
