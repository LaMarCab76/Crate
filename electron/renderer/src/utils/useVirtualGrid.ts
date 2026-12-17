import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { findScrollParent, type VirtualWindow } from './useVirtualRows'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface VirtualGridWindow extends VirtualWindow {
  cols: number
}

export interface UseVirtualGridOptions {
  overscanRows?: number
  threshold?: number
  defaultCols?: number
  defaultRowStride?: number
  layoutKey?: string
}

function sameGridWindow(a: VirtualGridWindow, b: VirtualGridWindow): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.padTop === b.padTop &&
    a.padBottom === b.padBottom &&
    a.cols === b.cols
  )
}

function sameVirtualWindow(a: VirtualWindow, b: VirtualWindow): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.padTop === b.padTop &&
    a.padBottom === b.padBottom
  )
}

function fullGridWindow(count: number, cols: number): VirtualGridWindow {
  return { start: 0, end: count, padTop: 0, padBottom: 0, cols }
}

function initialGridWindow(
  count: number,
  cols: number,
  rowStride: number,
  overscanRows: number,
  enabled: boolean,
): VirtualGridWindow {
  if (!enabled || rowStride <= 0) return fullGridWindow(count, cols)
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 900
  const totalRows = Math.ceil(count / cols)
  const endRow = Math.min(totalRows, Math.ceil(viewportH / rowStride) + overscanRows * 2)
  const end = Math.min(count, endRow * cols)
  return {
    start: 0,
    end,
    padTop: 0,
    padBottom: Math.max(0, (totalRows - endRow) * rowStride),
    cols,
  }
}

// Dependency-free row-chunked virtualization for responsive CSS Grids (`.grid`).
// An outer wrapper carries top/bottom padding so the container top stays anchored
// while the inner `.grid` renders only visible row slices, preserving all CSS
// grid rules (auto-fill columns, gap, editorial/dense layout overrides).
export function useVirtualGrid(
  count: number,
  options: UseVirtualGridOptions = {},
): {
  setContainer: (el: HTMLElement | null) => void
  setGrid: (el: HTMLElement | null) => void
  window: VirtualGridWindow
} {
  const {
    overscanRows = 3,
    threshold = 24,
    defaultCols = 5,
    defaultRowStride = 250,
    layoutKey = '',
  } = options
  const enabled = count > threshold

  const [win, setWin] = useState<VirtualGridWindow>(() =>
    initialGridWindow(count, defaultCols, defaultRowStride, overscanRows, enabled),
  )

  const containerRef = useRef<HTMLElement | null>(null)
  const gridRef = useRef<HTMLElement | null>(null)
  const scrollRef = useRef<HTMLElement | null>(null)
  const attachedGridRef = useRef<HTMLElement | null>(null)
  const lastGridWidthRef = useRef<number>(-1)
  const mountedRef = useRef(false)
  const [attachTick, setAttachTick] = useState(0)
  const frameRef = useRef(0)
  const pendingMeasureRef = useRef(false)

  const metricsRef = useRef({
    cols: defaultCols,
    rowStride: defaultRowStride,
    rowGap: 26,
  })
  const stateRef = useRef({ count, overscanRows, enabled, defaultCols, defaultRowStride })
  stateRef.current = { count, overscanRows, enabled, defaultCols, defaultRowStride }

  const measureMetrics = useCallback(() => {
    const grid = gridRef.current
    if (!grid) return
    const cs = getComputedStyle(grid)
    const rawCols = cs.gridTemplateColumns
    let cols = stateRef.current.defaultCols
    if (rawCols && rawCols !== 'none') {
      const tracks = rawCols.trim().split(/\s+/).filter(Boolean)
      if (tracks.length > 0) cols = tracks.length
    }
    const rowGap = Number.parseFloat(cs.rowGap) || 26
    const firstChild = grid.firstElementChild as HTMLElement | null
    const cardHeight = firstChild ? firstChild.offsetHeight : 0
    const rowStride = cardHeight > 0
      ? cardHeight + rowGap
      : metricsRef.current.rowStride || stateRef.current.defaultRowStride
    metricsRef.current = { cols: Math.max(1, cols), rowStride, rowGap }
  }, [])

  const recompute = useCallback(() => {
    const { count, overscanRows, enabled } = stateRef.current
    const container = containerRef.current
    const scroller = scrollRef.current
    const { cols, rowStride, rowGap } = metricsRef.current
    if (!enabled || !container || !scroller || rowStride <= 0) {
      const next = fullGridWindow(count, cols)
      setWin(prev => (sameGridWindow(prev, next) ? prev : next))
      return
    }
    const totalRows = Math.ceil(count / cols)
    const scrollRect = scroller.getBoundingClientRect()
    const containerTop = container.getBoundingClientRect().top
    const offsetAbove = scrollRect.top - containerTop
    const startRow = Math.max(0, Math.floor(offsetAbove / rowStride) - overscanRows)
    const visibleRows = Math.ceil(scrollRect.height / rowStride) + overscanRows * 2
    const endRow = Math.min(totalRows, startRow + visibleRows)
    const safeStartRow = Math.min(startRow, endRow)
    const start = Math.min(count, safeStartRow * cols)
    const end = Math.min(count, endRow * cols)
    const padTop = safeStartRow * rowStride
    const emptyGapAdjust = safeStartRow === endRow && totalRows > 0 ? rowGap : 0
    const padBottom = Math.max(0, (totalRows - endRow) * rowStride - emptyGapAdjust)
    const next: VirtualGridWindow = { start, end, padTop, padBottom, cols }
    setWin(prev => (sameGridWindow(prev, next) ? prev : next))
  }, [])

  const schedule = useCallback((withMeasure: boolean) => {
    if (withMeasure) pendingMeasureRef.current = true
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      if (pendingMeasureRef.current) {
        pendingMeasureRef.current = false
        measureMetrics()
      }
      recompute()
    })
  }, [measureMetrics, recompute])

  const scheduleScroll = useCallback(() => schedule(false), [schedule])
  const scheduleMeasure = useCallback(() => schedule(true), [schedule])

  const setContainer = useCallback((el: HTMLElement | null) => {
    if (containerRef.current === el) return
    containerRef.current = el
    scrollRef.current = el ? findScrollParent(el) : null
    if (mountedRef.current && stateRef.current.enabled && el != null) {
      setAttachTick(t => t + 1)
    }
  }, [])

  const setGrid = useCallback((el: HTMLElement | null) => {
    if (gridRef.current === el) return
    gridRef.current = el
    lastGridWidthRef.current = -1
    if (mountedRef.current && stateRef.current.enabled && attachedGridRef.current !== el) {
      setAttachTick(t => t + 1)
    }
  }, [])

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true
    if (!enabled) {
      attachedGridRef.current = null
      return
    }
    const container = containerRef.current
    const grid = gridRef.current
    if (container && !scrollRef.current) {
      scrollRef.current = findScrollParent(container)
    }
    const scroller = scrollRef.current
    attachedGridRef.current = grid
    if (!container || !grid || !scroller) return

    lastGridWidthRef.current = Math.round(grid.clientWidth)
    measureMetrics()
    recompute()

    scroller.addEventListener('scroll', scheduleScroll, { passive: true })
    window.addEventListener('resize', scheduleMeasure)
    const ro = new ResizeObserver(entries => {
      let widthChanged = false
      let scrollerChanged = false
      for (const entry of entries) {
        if (entry.target === grid) {
          const w = Math.round(entry.contentRect.width)
          if (w !== lastGridWidthRef.current) {
            lastGridWidthRef.current = w
            widthChanged = true
          }
        } else if (entry.target === scroller) {
          scrollerChanged = true
        }
      }
      if (widthChanged) scheduleMeasure()
      else if (scrollerChanged) scheduleScroll()
    })
    ro.observe(grid)
    ro.observe(scroller)

    return () => {
      scroller.removeEventListener('scroll', scheduleScroll)
      window.removeEventListener('resize', scheduleMeasure)
      ro.disconnect()
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      pendingMeasureRef.current = false
    }
  }, [enabled, attachTick, measureMetrics, recompute, scheduleScroll, scheduleMeasure])

  // Re-measure when the app layout mode changes (e.g. classic <-> editorial).
  useIsomorphicLayoutEffect(() => {
    if (!enabled) return
    measureMetrics()
    recompute()
  }, [layoutKey, enabled, measureMetrics, recompute])

  // Re-window when item count changes (filter / sort).
  useEffect(() => {
    if (!enabled) return
    recompute()
  }, [count, overscanRows, enabled, recompute])

  const disabledWindow = useMemo(() => fullGridWindow(count, metricsRef.current.cols), [count])
  return { setContainer, setGrid, window: enabled ? win : disabledWindow }
}

// Tracks an element's content width via ResizeObserver, only updating state
// when the rounded pixel width actually changes (ignores height changes).
export function useContainerWidth(defaultWidth = 960): {
  setRef: (el: HTMLElement | null) => void
  width: number
} {
  const [width, setWidth] = useState(defaultWidth)
  const elRef = useRef<HTMLElement | null>(null)
  const mountedRef = useRef(false)
  const [attachTick, setAttachTick] = useState(0)

  const setRef = useCallback((el: HTMLElement | null) => {
    if (elRef.current === el) return
    elRef.current = el
    if (mountedRef.current) setAttachTick(t => t + 1)
  }, [])

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true
    const el = elRef.current
    if (!el) return
    const update = (nextWidth: number) => {
      const floored = Math.floor(nextWidth)
      if (floored > 0) setWidth(prev => (prev === floored ? prev : floored))
    }
    const cs = getComputedStyle(el)
    const padX = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0)
    update(el.clientWidth - padX)

    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === el) {
          update(entry.contentRect.width)
        }
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [attachTick])

  return { setRef, width }
}

function lowerBound(offsets: Float64Array, target: number): number {
  let lo = 0
  let hi = offsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

// Variable-height virtual windowing backed by prefix sums + O(log N) binary search.
// Used for multi-section layouts (e.g. GenresView headers + chunked album rows).
export function useVirtualVariableRows(
  heights: readonly number[],
  overscanPx = 600,
  enabled = true,
): { setBody: (el: HTMLElement | null) => void; window: VirtualWindow } {
  const offsets = useMemo(() => {
    const arr = new Float64Array(heights.length + 1)
    let sum = 0
    for (let i = 0; i < heights.length; i++) {
      arr[i] = sum
      sum += heights[i]
    }
    arr[heights.length] = sum
    return arr
  }, [heights])

  const [win, setWin] = useState<VirtualWindow>(() => {
    const count = heights.length
    if (!enabled || count === 0) return { start: 0, end: count, padTop: 0, padBottom: 0 }
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 900
    const end = Math.min(count, lowerBound(offsets, viewportH + overscanPx) + 1)
    const total = offsets[count]
    return { start: 0, end, padTop: 0, padBottom: Math.max(0, total - offsets[end]) }
  })

  const bodyRef = useRef<HTMLElement | null>(null)
  const scrollRef = useRef<HTMLElement | null>(null)
  const attachedBodyRef = useRef<HTMLElement | null>(null)
  const mountedRef = useRef(false)
  const [attachTick, setAttachTick] = useState(0)
  const frameRef = useRef(0)
  const stateRef = useRef({ offsets, count: heights.length, overscanPx, enabled })
  stateRef.current = { offsets, count: heights.length, overscanPx, enabled }

  const recompute = useCallback(() => {
    const { offsets, count, overscanPx, enabled } = stateRef.current
    const body = bodyRef.current
    const scroller = scrollRef.current
    if (!enabled || !body || !scroller || count === 0) {
      const next: VirtualWindow = { start: 0, end: count, padTop: 0, padBottom: 0 }
      setWin(prev => (sameVirtualWindow(prev, next) ? prev : next))
      return
    }
    const scrollRect = scroller.getBoundingClientRect()
    const bodyTop = body.getBoundingClientRect().top
    const offsetAbove = scrollRect.top - bodyTop
    const total = offsets[count]

    const minY = Math.max(0, offsetAbove - overscanPx)
    const maxY = Math.min(total, offsetAbove + scrollRect.height + overscanPx)

    let start = lowerBound(offsets, minY)
    if (start > 0 && offsets[start] > minY) start -= 1
    start = Math.max(0, Math.min(start, count))

    let end = lowerBound(offsets, maxY)
    if (end < count && offsets[end] < maxY) end += 1
    end = Math.max(start, Math.min(end, count))

    const next: VirtualWindow = {
      start,
      end,
      padTop: offsets[start],
      padBottom: Math.max(0, total - offsets[end]),
    }
    setWin(prev => (sameVirtualWindow(prev, next) ? prev : next))
  }, [])

  const schedule = useCallback(() => {
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      recompute()
    })
  }, [recompute])

  const setBody = useCallback((el: HTMLElement | null) => {
    if (bodyRef.current === el) return
    bodyRef.current = el
    scrollRef.current = el ? findScrollParent(el) : null
    if (mountedRef.current && stateRef.current.enabled && attachedBodyRef.current !== el) {
      setAttachTick(t => t + 1)
    }
  }, [])

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true
    if (!enabled) {
      attachedBodyRef.current = null
      return
    }
    const body = bodyRef.current
    if (body && !scrollRef.current) {
      scrollRef.current = findScrollParent(body)
    }
    const scroller = scrollRef.current
    attachedBodyRef.current = body
    if (!body || !scroller) return

    recompute()
    scroller.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    const ro = new ResizeObserver(schedule)
    ro.observe(scroller)

    return () => {
      scroller.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      ro.disconnect()
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
    }
  }, [enabled, attachTick, recompute, schedule])

  useEffect(() => {
    if (!enabled) return
    recompute()
  }, [offsets, overscanPx, enabled, recompute])

  const disabledWindow = useMemo<VirtualWindow>(
    () => ({ start: 0, end: heights.length, padTop: 0, padBottom: 0 }),
    [heights.length],
  )
  return { setBody, window: enabled ? win : disabledWindow }
}
