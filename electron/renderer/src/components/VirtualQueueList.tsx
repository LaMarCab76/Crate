import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'

export interface VirtualQueueWindow {
  start: number
  end: number
  padTop: number
  padBottom: number
}

interface UseVirtualQueueWindowOptions {
  count: number
  rowHeight: number
  overscan?: number
  threshold?: number
  scrollRef: RefObject<HTMLElement | null>
  anchorRef: RefObject<HTMLElement | null>
  anchorEdge?: 'top' | 'bottom'
}

const DEFAULT_OVERSCAN = 8
const DEFAULT_THRESHOLD = 30

function fullWindow(count: number): VirtualQueueWindow {
  return { start: 0, end: count, padTop: 0, padBottom: 0 }
}

function initialWindow(count: number, rowHeight: number, overscan: number, threshold: number): VirtualQueueWindow {
  if (count <= threshold || rowHeight <= 0) return fullWindow(count)
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 900
  const end = Math.min(count, Math.ceil(viewportH / rowHeight) + overscan * 2)
  return { start: 0, end, padTop: 0, padBottom: Math.max(0, (count - end) * rowHeight) }
}

// Spacer-based row windowing for `overflow-y: auto` queue containers where
// non-virtual header rows ("Playing from", "Now Playing") sit above the
// virtualized section. Includes an equality bailout so scrolling within the
// current [start, end) window triggers zero React re-renders.
export function useVirtualQueueWindow({
  count,
  rowHeight,
  overscan = DEFAULT_OVERSCAN,
  threshold = DEFAULT_THRESHOLD,
  scrollRef,
  anchorRef,
  anchorEdge = 'bottom',
}: UseVirtualQueueWindowOptions): VirtualQueueWindow {
  const [win, setWin] = useState<VirtualQueueWindow>(() =>
    initialWindow(count, rowHeight, overscan, threshold),
  )
  const frameRef = useRef(0)
  const stateRef = useRef({ count, rowHeight, overscan, threshold, anchorEdge })
  stateRef.current = { count, rowHeight, overscan, threshold, anchorEdge }

  const commitWindow = useCallback((next: VirtualQueueWindow) => {
    setWin(prev =>
      prev.start === next.start
      && prev.end === next.end
      && prev.padTop === next.padTop
      && prev.padBottom === next.padBottom
        ? prev
        : next,
    )
  }, [])

  const recompute = useCallback(() => {
    const { count: itemCount, rowHeight: stride, overscan: extra, threshold: minCount, anchorEdge: edge } = stateRef.current
    if (itemCount <= minCount || stride <= 0) {
      commitWindow(fullWindow(itemCount))
      return
    }
    const scroller = scrollRef.current
    const anchor = anchorRef.current
    if (!scroller || !anchor) {
      commitWindow(initialWindow(itemCount, stride, extra, minCount))
      return
    }
    const scrollRect = scroller.getBoundingClientRect()
    if (scrollRect.height <= 0) {
      commitWindow(initialWindow(itemCount, stride, extra, minCount))
      return
    }
    const anchorRect = anchor.getBoundingClientRect()
    const anchorY = edge === 'top' ? anchorRect.top : anchorRect.bottom
    const offsetAbove = scrollRect.top - anchorY
    const start = Math.max(0, Math.floor(offsetAbove / stride) - extra)
    const visibleCount = Math.ceil(scrollRect.height / stride) + extra * 2
    const end = Math.min(itemCount, start + visibleCount)
    const safeStart = Math.min(start, end)
    commitWindow({
      start: safeStart,
      end,
      padTop: safeStart * stride,
      padBottom: Math.max(0, (itemCount - end) * stride),
    })
  }, [anchorRef, commitWindow, scrollRef])

  const schedule = useCallback(() => {
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      recompute()
    })
  }, [recompute])

  const active = count > threshold && rowHeight > 0

  useEffect(() => {
    if (!active) {
      commitWindow(fullWindow(count))
      return
    }
    const scroller = scrollRef.current
    if (!scroller) return
    scroller.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    ro?.observe(scroller)
    recompute()
    return () => {
      scroller.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      ro?.disconnect()
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
    }
  }, [active, commitWindow, count, recompute, schedule, scrollRef])

  useEffect(() => {
    if (!active) {
      commitWindow(fullWindow(count))
      return
    }
    schedule()
  }, [active, commitWindow, count, rowHeight, schedule])

  return win
}
