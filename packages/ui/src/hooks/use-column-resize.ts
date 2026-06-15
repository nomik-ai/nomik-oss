// Shared, primitive-agnostic column-resize engine for our two table primitives (DataGrid + Table).
// Owns a per-column width map (keyed by a stable column id), localStorage persistence, and the drag +
// keyboard interaction for a resize grip. The primitives differ only in HOW a width is APPLIED (DataGrid
// = flex inline style on a div; Table = a <colgroup><col> in a table-layout:fixed table) and WHERE the
// grip mounts — that distinction stays in each primitive, the mechanics live here.
//
// Mirrors the pointer-capture + body-cursor idiom of workspace-web's useResizableWidth (the panel
// splitter), generalized from one width to a map.

import * as React from "react";

const DEFAULT_MIN = 64;
const DEFAULT_MAX = 1200;

export interface ColumnResizeHandleProps {
  role: "separator";
  "aria-orientation": "vertical";
  "aria-label": string;
  tabIndex: 0;
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onDoubleClick: (e: React.MouseEvent<HTMLElement>) => void;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
}

export interface UseColumnResizeOptions {
  /** Persist widths under this key in localStorage. Omit for ephemeral (per-mount) widths. */
  storageKey?: string;
  /** Minimum column width in px. Default 64. */
  minWidth?: number;
  /** Maximum column width in px. Default 1200. */
  maxWidth?: number;
}

export interface UseColumnResizeResult {
  /** Per-column width overrides in px, keyed by column id. Absent id ⇒ use the column's natural width. */
  widths: Record<string, number>;
  /** True while a drag is in flight (drive a body cursor lock / disable selection). */
  resizing: boolean;
  /**
   * Props to spread on the drag grip element. `getStartWidth` is read once at drag start when the column
   * has no override yet — return the live rendered width (e.g. the header cell's offsetWidth) so a flexible
   * column resizes from where it actually is rather than snapping.
   */
  getHandleProps: (columnId: string, getStartWidth: () => number) => ColumnResizeHandleProps;
  /** Fill widths for columns that don't have one yet (used to seed measured natural widths). No-op for set columns. */
  seedWidths: (entries: Record<string, number>) => void;
  /** Clear one column's override (snap back to natural width). */
  reset: (columnId: string) => void;
  /** Clear every override. */
  resetAll: () => void;
}

function loadWidths(storageKey?: string): Record<string, number> {
  if (!storageKey || typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function useColumnResize(options: UseColumnResizeOptions = {}): UseColumnResizeResult {
  const { storageKey, minWidth = DEFAULT_MIN, maxWidth = DEFAULT_MAX } = options;
  const clamp = React.useCallback(
    (w: number) => Math.max(minWidth, Math.min(maxWidth, Math.round(w))),
    [minWidth, maxWidth],
  );

  const [widths, setWidths] = React.useState<Record<string, number>>(() => loadWidths(storageKey));
  const [resizing, setResizing] = React.useState(false);
  // The active drag: which column, where the pointer started, and the width at that moment. A ref (not
  // state) so pointermove reads it synchronously without re-subscribing handlers.
  const drag = React.useRef<{ id: string; startX: number; startW: number } | null>(null);

  // Persist on change. Empty map ⇒ remove the key so a reset doesn't leave a stale {} behind.
  React.useEffect(() => {
    if (!storageKey || typeof window === "undefined") return;
    try {
      if (Object.keys(widths).length === 0) window.localStorage.removeItem(storageKey);
      else window.localStorage.setItem(storageKey, JSON.stringify(widths));
    } catch {
      // quota / private mode — persistence is best-effort, never fatal.
    }
  }, [widths, storageKey]);

  // Body cursor + selection lock during a drag, restored on drag end / unmount (matches useResizableWidth).
  React.useEffect(() => {
    if (!resizing) return;
    const prevSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.body.style.userSelect = prevSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [resizing]);

  const setWidth = React.useCallback(
    (id: string, w: number) => setWidths((prev) => ({ ...prev, [id]: clamp(w) })),
    [clamp],
  );

  const seedWidths = React.useCallback(
    (entries: Record<string, number>) =>
      setWidths((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [k, v] of Object.entries(entries)) {
          if (next[k] == null && Number.isFinite(v) && v > 0) {
            next[k] = clamp(v);
            changed = true;
          }
        }
        return changed ? next : prev;
      }),
    [clamp],
  );

  const reset = React.useCallback(
    (id: string) =>
      setWidths((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }),
    [],
  );
  const resetAll = React.useCallback(() => setWidths({}), []);

  const getHandleProps = React.useCallback(
    (columnId: string, getStartWidth: () => number): ColumnResizeHandleProps => ({
      role: "separator",
      "aria-orientation": "vertical",
      "aria-label": "Resize column",
      tabIndex: 0,
      onPointerDown: (e) => {
        if (e.button !== 0) return; // primary button only
        e.preventDefault();
        e.stopPropagation(); // never let the grip trigger a header sort / row select
        const startW = widths[columnId] ?? getStartWidth();
        drag.current = { id: columnId, startX: e.clientX, startW };
        e.currentTarget.setPointerCapture(e.pointerId);
        setResizing(true);
      },
      onPointerMove: (e) => {
        const d = drag.current;
        if (!d) return;
        setWidth(d.id, d.startW + (e.clientX - d.startX));
      },
      onPointerUp: (e) => {
        if (!drag.current) return;
        drag.current = null;
        e.currentTarget.releasePointerCapture?.(e.pointerId);
        setResizing(false);
      },
      onKeyDown: (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.shiftKey ? 24 : 8;
        const base = widths[columnId] ?? getStartWidth();
        setWidth(columnId, base + (e.key === "ArrowLeft" ? -step : step));
      },
      onDoubleClick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        reset(columnId); // double-click a grip ⇒ snap that column back to its natural width
      },
      onClick: (e) => e.stopPropagation(),
    }),
    [widths, setWidth, reset],
  );

  return { widths, resizing, getHandleProps, seedWidths, reset, resetAll };
}
