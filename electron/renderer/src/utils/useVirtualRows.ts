import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

// Dependency-free row windowing for fixed-height lists and <tbody> tables.
// Only the rows overlapping the scroll viewport (plus overscan) are rendered; the
// scrolled-away rows are replaced by two spacers so the scrollbar geometry and
// sticky headers stay identical to rendering every row.
//
// Safety: if virtualization is disabled or the scroll parent / positive row
// height can't be determined it falls back to rendering every row, so it can
// never hide content by mistake.

export interface VirtualWindow {
  start: number // first row index to render (inclusive)
  end: number // one past the last row index to render (exclusive)
  padTop: number // px of spacer above the rendered rows
  padBottom: number // px of spacer below the rendered rows
}

function sameWindow(a: VirtualWindow, b: VirtualWindow): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.padTop === b.padTop &&
    a.padBottom === b.padBottom
  )
}

const fullWindow = (count: number): VirtualWindow => ({
  start: 0,
  end: count,
  padTop: 0,
  padBottom: 0,
})

// Best-effort first paint: assume the list starts at the top (true on mount /
// navigation) and render roughly a viewport's worth so we never paint all N rows.
function initialWindow(count: number, rowHeight: number, overscan: number, enabled: boolean): VirtualWindow {
  if (!enabled || rowHeight <= 0) return fullWindow(count)
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 900
  const end = Math.min(count, Math.ceil(viewportH / rowHeight) + overscan * 2)
  return { start: 0, end, padTop: 0, padBottom: Math.max(0, (count - end) * rowHeight) }
}

export function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const oy = getComputedStyle(node).overflowY
    if (oy === 'auto' || oy === 'scroll') return node
    node = node.parentElement
  }
  return null
}

export function useVirtualRows(
  count: number,
  rowHeight: number,
  overscan = 10,
  enabled = true,
): { setBody: (el: HTMLElement | null) => void; window: VirtualWindow } {
  const [win, setWin] = useState<VirtualWindow>(() => initialWindow(count, rowHeight, overscan, enabled))
  const bodyRef = useRef<HTMLElement | null>(null)
  const scrollRef = useRef<HTMLElement | null>(null)
  const attachedBodyRef = useRef<HTMLElement | null>(null)
  const mountedRef = useRef(false)
  const [attachTick, setAttachTick] = useState(0)
  const frame = useRef(0)
  // Latest values read inside the (stable) recompute callback without re-creating it.
  const stateRef = useRef({ count, rowHeight, overscan, enabled })
  stateRef.current = { count, rowHeight, overscan, enabled }

  const recompute = useCallback(() => {
    const { count, rowHeight, overscan, enabled } = stateRef.current
    const body = bodyRef.current
    const scroller = scrollRef.current
    if (!enabled || !body || !scroller || rowHeight <= 0) {
      const next = fullWindow(count)
      setWin(prev => (sameWindow(prev, next) ? prev : next))
      return
    }
    const scrollRect = scroller.getBoundingClientRect()
    // The body top stays anchored to the virtual content top (the top spacer
    // occupies scrolled-past space), so this measurement is stable while scrolling.
    const bodyTop = body.getBoundingClientRect().top
    const offsetAbove = scrollRect.top - bodyTop
    const start = Math.max(0, Math.floor(offsetAbove / rowHeight) - overscan)
    const visible = Math.ceil(scrollRect.height / rowHeight) + overscan * 2
    const end = Math.min(count, start + visible)
    const safeStart = Math.min(start, end)
    const next: VirtualWindow = {
      start: safeStart,
      end,
      padTop: safeStart * rowHeight,
      padBottom: Math.max(0, (count - end) * rowHeight),
    }
    setWin(prev => (sameWindow(prev, next) ? prev : next))
  }, [])

  const schedule = useCallback(() => {
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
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

  useEffect(() => {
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
    scroller.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    const ro = new ResizeObserver(schedule)
    ro.observe(scroller)
    recompute()
    return () => {
      scroller.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      ro.disconnect()
      if (frame.current) {
        cancelAnimationFrame(frame.current)
        frame.current = 0
      }
    }
  }, [enabled, attachTick, schedule, recompute])

  // Re-window when the data set or row height changes (filter / sort / density).
  useEffect(() => {
    if (!enabled) return
    recompute()
  }, [count, rowHeight, overscan, enabled, recompute])

  const disabledWindow = useMemo(() => fullWindow(count), [count])
  return { setBody, window: enabled ? win : disabledWindow }
}
