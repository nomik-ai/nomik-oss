import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'

interface Options {
  storageKey: string
  defaultWidth: number
  min: number
  max: number
  /** CSS custom property the live drag writes to (the panel reads it via
   *  `w-[var(--…)]`). Defaults to the thread pane's var; WidgetPane passes its own
   *  so the two right-docked panes don't share one variable. */
  cssVar?: string
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

// A right-docked, drag-to-resize panel width (persisted to localStorage). Performance: during a drag
// the width is written straight to a CSS variable on the panel element (via `ref`) — React does NOT
// re-render per pointer move (so the virtualized panel stays smooth); state is committed once on
// release. Keyboard-accessible (arrow keys on the handle) and double-click to reset.
export function useResizablePanel({ storageKey, defaultWidth, min, max, cssVar = '--thread-w' }: Options) {
  const read = () => {
    if (typeof window === 'undefined') return defaultWidth
    const saved = Number(localStorage.getItem(storageKey))
    return Number.isFinite(saved) && saved > 0 ? clamp(saved, min, max) : defaultWidth
  }
  const [width, setWidth] = useState<number>(read)
  const widthRef = useRef<number>(width)
  const elRef = useRef<HTMLDivElement | null>(null)
  const [dragging, setDragging] = useState(false)

  // Body-style side effects driven declaratively (Rules-of-React: don't mutate
  // module-scoped state inside handlers — match the useResizableWidth fix).
  // Cleanup restores prior values so unmount mid-drag never leaves the cursor
  // locked.
  useEffect(() => {
    if (!dragging) return
    const prevSelect = document.body.style.userSelect
    const prevCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    return () => {
      document.body.style.userSelect = prevSelect
      document.body.style.cursor = prevCursor
    }
  }, [dragging])

  // Live drag: mutate the CSS var directly, no re-render. `effectiveMax`
  // is inlined inside the callback so its `window.innerWidth` read happens
  // at call time (not at hook-mount time) and exhaustive-deps doesn't need
  // to track a function reference. Keep the channel usable: never let the
  // panel take the whole row.
  const apply = useCallback((w: number) => {
    const effectiveMax = Math.min(max, (typeof window !== 'undefined' ? window.innerWidth : 1280) - 360)
    const c = clamp(w, min, effectiveMax)
    widthRef.current = c
    elRef.current?.style.setProperty(cssVar, `${c}px`)
  }, [min, max, cssVar])

  const commit = useCallback(() => {
    setWidth(widthRef.current)
    try { localStorage.setItem(storageKey, String(widthRef.current)) } catch { /* private mode */ }
  }, [storageKey])

  const onPointerDown = useCallback((e: PointerEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = widthRef.current
    const move = (ev: globalThis.PointerEvent) => apply(startW + (startX - ev.clientX)) // handle is LEFT of the panel → drag left widens
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDragging(false)
      commit()
    }
    setDragging(true)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }, [apply, commit])

  const onKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    apply(widthRef.current + (e.key === 'ArrowLeft' ? 24 : -24))
    commit()
  }, [apply, commit])

  const reset = useCallback(() => { apply(defaultWidth); commit() }, [apply, commit, defaultWidth])

  return { width, elRef, onPointerDown, onKeyDown, reset }
}
