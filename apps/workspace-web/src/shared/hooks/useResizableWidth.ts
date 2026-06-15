// Drag-to-resize width with pointer capture, clamping, and optional localStorage persistence.
// Cross-cutting: the workspace panel (handle on the LEFT edge → grows leftward), the explorer/editor
// split (handle on the RIGHT of the tree → grows rightward), and the workspace sidebar (handle on its
// RIGHT edge → grows rightward). `edge` flips the drag sign.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'

interface Options {
  min: number
  max: number
  edge?: 'left' | 'right'
  storageKey?: string
}

export function useResizableWidth(initial: number, { min, max, edge = 'right', storageKey }: Options) {
  const clamp = (w: number) => Math.min(max, Math.max(min, w))
  const [width, setWidth] = useState(() => {
    const saved = storageKey ? Number(localStorage.getItem(storageKey)) : NaN
    return clamp(Number.isFinite(saved) && saved > 0 ? saved : initial)
  })
  const widthRef = useRef(width)
  const drag = useRef<{ startX: number; startW: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  // Body-style mutation moved into a declarative effect (Rules-of-React + React
  // Compiler — handlers shouldn't write to module-scoped state directly). The
  // cleanup restores prior values so unmount mid-drag never leaves the cursor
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

  const onPointerDown = (e: ReactPointerEvent) => {
    e.preventDefault()
    drag.current = { startX: e.clientX, startW: widthRef.current }
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
  }
  const onPointerMove = (e: ReactPointerEvent) => {
    if (!drag.current) return
    const dx = e.clientX - drag.current.startX
    widthRef.current = clamp(drag.current.startW + (edge === 'left' ? -dx : dx))
    setWidth(widthRef.current)
  }
  const onPointerUp = (e: ReactPointerEvent) => {
    if (!drag.current) return
    drag.current = null
    e.currentTarget.releasePointerCapture?.(e.pointerId)
    setDragging(false)
    if (storageKey) localStorage.setItem(storageKey, String(widthRef.current))
  }

  return { width, onPointerDown, onPointerMove, onPointerUp }
}
