// next-UX records-plane B2 — gate for the @nomik/ui DataGrid's WAI-ARIA roving-tabindex keyboard
// model (RECORDS-PLANE-UX-SPEC §10). The keynav is a PURE function in @nomik/ui; this exercises the
// full truth table through the package barrel (which also proves the export is wired). The component
// owns mounting the scrolled-in virtualized row before focus — out of scope here.
import { describe, it, expect } from 'vitest'
import { nextGridCell, isGridNavKey } from '@nomik/ui'

// A 5×3 grid, viewport = 2 rows (PageUp/Down jump).
const grid = { rowCount: 5, colCount: 3, pageSize: 2 }

describe('nextGridCell — arrows move one cell, clamped to bounds', () => {
  it('ArrowDown / ArrowUp walk rows and clamp at the edges', () => {
    expect(nextGridCell({ row: 0, col: 0 }, 'ArrowDown', grid)).toEqual({ row: 1, col: 0 })
    expect(nextGridCell({ row: 2, col: 1 }, 'ArrowUp', grid)).toEqual({ row: 1, col: 1 })
    expect(nextGridCell({ row: 0, col: 0 }, 'ArrowUp', grid)).toEqual({ row: 0, col: 0 }) // top edge
    expect(nextGridCell({ row: 4, col: 0 }, 'ArrowDown', grid)).toEqual({ row: 4, col: 0 }) // bottom edge
  })
  it('ArrowRight / ArrowLeft walk columns and clamp at the edges', () => {
    expect(nextGridCell({ row: 1, col: 0 }, 'ArrowRight', grid)).toEqual({ row: 1, col: 1 })
    expect(nextGridCell({ row: 1, col: 2 }, 'ArrowRight', grid)).toEqual({ row: 1, col: 2 }) // right edge
    expect(nextGridCell({ row: 1, col: 0 }, 'ArrowLeft', grid)).toEqual({ row: 1, col: 0 }) // left edge
  })
})

describe('nextGridCell — Home/End move to row ends; Ctrl+Home/End to grid corners', () => {
  it('Home/End without ctrl stay in the current row', () => {
    expect(nextGridCell({ row: 2, col: 2 }, 'Home', grid)).toEqual({ row: 2, col: 0 })
    expect(nextGridCell({ row: 2, col: 0 }, 'End', grid)).toEqual({ row: 2, col: 2 })
  })
  it('Ctrl+Home/End jump to the first/last cell of the whole grid', () => {
    expect(nextGridCell({ row: 3, col: 2 }, 'Home', { ...grid, ctrl: true })).toEqual({ row: 0, col: 0 })
    expect(nextGridCell({ row: 0, col: 0 }, 'End', { ...grid, ctrl: true })).toEqual({ row: 4, col: 2 })
  })
})

describe('nextGridCell — PageUp/Down jump one viewport, clamped', () => {
  it('jumps pageSize rows and clamps', () => {
    expect(nextGridCell({ row: 0, col: 1 }, 'PageDown', grid)).toEqual({ row: 2, col: 1 })
    expect(nextGridCell({ row: 4, col: 1 }, 'PageUp', grid)).toEqual({ row: 2, col: 1 })
    expect(nextGridCell({ row: 4, col: 1 }, 'PageDown', grid)).toEqual({ row: 4, col: 1 }) // clamps at bottom
    expect(nextGridCell({ row: 1, col: 1 }, 'PageUp', grid)).toEqual({ row: 0, col: 1 }) // clamps at top
  })
})

describe('nextGridCell — edge cases', () => {
  it('an unhandled key returns the current cell unchanged', () => {
    const cur = { row: 2, col: 1 }
    expect(nextGridCell(cur, 'Enter', grid)).toBe(cur)
    expect(nextGridCell(cur, 'a', grid)).toBe(cur)
  })
  it('an empty grid clamps every move to {0,0}', () => {
    const empty = { rowCount: 0, colCount: 0 }
    for (const k of ['ArrowDown', 'ArrowRight', 'End', 'PageDown']) {
      expect(nextGridCell({ row: 0, col: 0 }, k, empty)).toEqual({ row: 0, col: 0 })
    }
  })
  it('defaults pageSize to 10 when omitted', () => {
    expect(nextGridCell({ row: 0, col: 0 }, 'PageDown', { rowCount: 50, colCount: 2 })).toEqual({ row: 10, col: 0 })
  })
})

describe('isGridNavKey — only the eight grid-navigation keys', () => {
  it('returns true for every nav key', () => {
    for (const k of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']) {
      expect(isGridNavKey(k), k).toBe(true)
    }
  })
  it('returns false for keys the grid model does not own', () => {
    for (const k of ['Enter', 'Escape', 'Tab', ' ', 'a', 'F2']) {
      expect(isGridNavKey(k), k).toBe(false)
    }
  })
})
