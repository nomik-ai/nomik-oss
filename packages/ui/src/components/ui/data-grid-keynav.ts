// next-UX records-plane B2 — the WAI-ARIA "data grid" roving-tabindex keyboard model, as a PURE
// function so it's unit-gated independent of React/virtualization (the spec, RECORDS-PLANE-UX-SPEC §10,
// calls the ARIA grid "the real headless cost"). Given the focused cell + a key, returns the next
// focused cell, clamped to the grid bounds. The component (data-grid.tsx) owns mounting the target
// virtualized row before focusing — this only computes WHERE focus goes.

export interface GridCellPos {
  /** 0-based body-row index (header is separate). */
  row: number;
  /** 0-based column index. */
  col: number;
}

/** The W3C data-grid arrow model: arrows move one cell; Home/End = row ends; Ctrl+Home/End = grid
 *  corners; PageUp/Down = a viewport jump (`pageSize` rows). Returns the SAME object identity-wise only
 *  when nothing moved is NOT guaranteed — callers compare by value. Out-of-range stays clamped. */
export function nextGridCell(
  cur: GridCellPos,
  key: string,
  opts: { rowCount: number; colCount: number; pageSize?: number; ctrl?: boolean },
): GridCellPos {
  const maxRow = Math.max(0, opts.rowCount - 1);
  const maxCol = Math.max(0, opts.colCount - 1);
  const page = Math.max(1, opts.pageSize ?? 10);
  const clamp = (r: number, c: number): GridCellPos => ({
    row: Math.min(Math.max(r, 0), maxRow),
    col: Math.min(Math.max(c, 0), maxCol),
  });

  switch (key) {
    case 'ArrowUp':    return clamp(cur.row - 1, cur.col);
    case 'ArrowDown':  return clamp(cur.row + 1, cur.col);
    case 'ArrowLeft':  return clamp(cur.row, cur.col - 1);
    case 'ArrowRight': return clamp(cur.row, cur.col + 1);
    case 'Home':       return opts.ctrl ? clamp(0, 0) : clamp(cur.row, 0);
    case 'End':        return opts.ctrl ? clamp(maxRow, maxCol) : clamp(cur.row, maxCol);
    case 'PageUp':     return clamp(cur.row - page, cur.col);
    case 'PageDown':   return clamp(cur.row + page, cur.col);
    default:           return cur;
  }
}

/** True iff `key` is one this model handles (so the component can preventDefault only for those). */
export function isGridNavKey(key: string): boolean {
  return key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight'
    || key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown';
}
