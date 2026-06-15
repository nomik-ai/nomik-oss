// next-UX records-plane B2 (RECORDS-PLANE-UX-SPEC §3–§10) — the foundational headless, VIRTUALIZED,
// accessible DataGrid. U0 = READ-ONLY: TanStack Table (column/row model) + TanStack Virtual (row
// windowing — ~30 rows in the DOM of 1M) + the full WAI-ARIA "data grid" roles & roving-tabindex
// keyboard model (§10, the real headless cost). Editing, sorting state, kanban/calendar, and the
// field-type cell registry are later phases (U1+); this is the substrate they render on.

import * as React from "react";
import {
  useReactTable,
  getCoreRowModel,
  flexRender,
  type ColumnDef,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "../../utils/cn";
import { EmptyState } from "./empty-state";
import { LoadingState } from "./loading-state";
import { nextGridCell, isGridNavKey, type GridCellPos } from "./data-grid-keynav";
import { useColumnResize } from "../../hooks/use-column-resize";

export type DataGridSortDir = "asc" | "desc";

export interface DataGridColumn<T> {
  /** Stable column id (also the ARIA col key). */
  id: string;
  header: React.ReactNode;
  /** Read renderer for a row's cell (U0 is read-only). */
  cell: (row: T) => React.ReactNode;
  /** Fixed pixel width; defaults to flex. */
  width?: number;
  align?: "left" | "right" | "center";
  /** When set, the header is a sort button + carries aria-sort. */
  sortable?: boolean;
}

export interface DataGridProps<T> {
  columns: DataGridColumn<T>[];
  rows: T[];
  getRowId: (row: T) => string;
  /** Accessible name for the grid (role="grid" with no name is invisible to AT). REQUIRED. */
  ariaLabel: string;
  /** Estimated row height for the virtualizer (px). Default 40. */
  estimateRowHeight?: number;
  /** Rows rendered beyond the viewport each side. Default 8. */
  overscan?: number;
  /** Current sort (display + aria-sort); U0 is controlled — the consumer sorts the data. */
  sort?: { columnId: string; dir: DataGridSortDir } | null;
  onSortChange?: (columnId: string) => void;
  /** Container height (the scroll viewport). Default '60vh'. Pass "fill" to size the body as a
   *  flex item instead (`flex-1 min-h-0`) — the grid then fills its parent, which must constrain
   *  its height (e.g. the grid gets `className="min-h-0 flex-1"` inside a column flex). The flex
   *  item still has a definite clientHeight, so the virtualizer windows correctly. */
  height?: number | string;
  /** Show a loading state in the body instead of rows (e.g. the first page is in flight). */
  loading?: boolean;
  /** Body content when there are no rows and not loading. Defaults to a plain "No records" EmptyState. */
  emptyState?: React.ReactNode;
  /** Fire when a cell is ACTIVATED — Enter/F2 on the focused cell, or a double-click. The generic seam
   *  an editable consumer (U1+) uses to open an inline editor; omit it and the grid stays read-only (U0). */
  onCellActivate?: (rowId: string, columnId: string) => void;
  /** Enable drag-to-resize column widths (a grip on each header's right edge; ←/→ to nudge, double-click
   *  to reset). A resized column becomes fixed-width; un-resized columns keep their flex/`width` behavior. */
  resizable?: boolean;
  /** When `resizable`, persist per-column widths under this localStorage key (e.g. per workspace+type). */
  columnWidthStorageKey?: string;
  className?: string;
}

const ALIGN: Record<NonNullable<DataGridColumn<unknown>["align"]>, string> = {
  left: "text-left",
  right: "text-right",
  center: "text-center",
};

export function DataGrid<T>({
  columns,
  rows,
  getRowId,
  ariaLabel,
  estimateRowHeight = 40,
  overscan = 8,
  sort = null,
  onSortChange,
  height = "60vh",
  loading = false,
  emptyState,
  onCellActivate,
  resizable = false,
  columnWidthStorageKey,
  className,
}: DataGridProps<T>) {
  // Column resize (opt-in). Width override map wins over a column's declared `width`; a flex column
  // (no `width`) measures its live header-cell width at drag start so it resizes from where it sits.
  const { widths, getHandleProps } = useColumnResize({ storageKey: columnWidthStorageKey });
  const headerCellRefs = React.useRef<Record<string, HTMLDivElement | null>>({});
  const headerScrollRef = React.useRef<HTMLDivElement | null>(null);
  const colStyle = (c: DataGridColumn<T>): React.CSSProperties => {
    const w = widths[c.id] ?? c.width;
    return w ? { width: w, flex: "0 0 auto" } : { flex: "1 1 0" };
  };
  // TanStack Table — display columns over our own cell renderers (read-only U0).
  const tableColumns = React.useMemo<ColumnDef<T>[]>(
    () =>
      columns.map((c) => ({
        id: c.id,
        header: () => c.header,
        cell: (ctx) => c.cell(ctx.row.original),
      })),
    [columns],
  );

  const table = useReactTable({
    data: rows,
    columns: tableColumns,
    getRowId: (r) => getRowId(r),
    getCoreRowModel: getCoreRowModel(),
  });
  const tableRows = table.getRowModel().rows;

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimateRowHeight,
    overscan,
  });

  // Roving tabindex (§10): exactly one cell is tabbable; arrows/Home/End/Page move it. The active
  // cell's row is scrolled into view (mounting it) before focus, so AT never loses the focused cell.
  const [active, setActive] = React.useState<GridCellPos>({ row: 0, col: 0 });
  // Only programmatically move focus in response to keyboard nav — never on mount (no focus steal)
  // and never on a click (the browser already focused the clicked cell).
  const wantFocus = React.useRef(false);
  // Focus the active cell via a CALLBACK ref — it fires the moment the node attaches, which for a LARGE
  // keyboard jump (Ctrl+End/Home, PageUp/Down) is AFTER the state update, once `scrollToIndex` has
  // brought that far-off virtualized row into existence. A focus effect keyed on `active` runs once and
  // would no-op when the target row isn't mounted yet → focus silently lost on big jumps.
  const focusActiveCell = React.useCallback((node: HTMLDivElement | null) => {
    if (node && wantFocus.current) {
      wantFocus.current = false;
      node.focus();
    }
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Activate the focused cell (Enter/F2) → the editable-consumer seam. A mounted inline editor
    // stops propagation, so these never fire while editing.
    if ((e.key === "Enter" || e.key === "F2") && onCellActivate) {
      e.preventDefault();
      const r = tableRows[active.row];
      const col = columns[active.col];
      if (r && col) onCellActivate(r.id, col.id);
      return;
    }
    if (!isGridNavKey(e.key)) return;
    e.preventDefault();
    const next = nextGridCell(active, e.key, {
      rowCount: tableRows.length,
      colCount: columns.length,
      ctrl: e.ctrlKey || e.metaKey,
      pageSize: Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? estimateRowHeight * 10) / estimateRowHeight)),
    });
    if (next.row !== active.row || next.col !== active.col) {
      wantFocus.current = true;
      virtualizer.scrollToIndex(next.row, { align: "auto" });
      setActive(next);
    }
  };

  const virtualRows = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  return (
    <div
      role="grid"
      aria-label={ariaLabel}
      aria-rowcount={tableRows.length + 1 /* + header */}
      aria-colcount={columns.length}
      className={cn("flex flex-col overflow-hidden rounded-lg border border-border bg-card text-sm", className)}
      onKeyDown={onKeyDown}
    >
      {/* Header rowgroup — sticky. overflow-hidden so it can be panned programmatically in lock-step with
          the body's horizontal scroll (the body owns the scrollbar; resized columns can overflow it). */}
      <div ref={headerScrollRef} role="rowgroup" className="shrink-0 overflow-hidden border-b border-border bg-muted/40">
        <div role="row" aria-rowindex={1} className="flex">
          {columns.map((c, ci) => {
            const sorted = sort?.columnId === c.id ? sort.dir : undefined;
            return (
              <div
                key={c.id}
                ref={(el) => { headerCellRefs.current[c.id] = el; }}
                role="columnheader"
                aria-colindex={ci + 1}
                aria-sort={c.sortable ? (sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none") : undefined}
                style={colStyle(c)}
                className={cn("relative min-w-0 px-3 py-2 font-medium text-muted-foreground", resizable && "group/col", c.align && ALIGN[c.align])}
              >
                {c.sortable && onSortChange ? (
                  <button type="button" onClick={() => onSortChange(c.id)} className="inline-flex max-w-full items-center gap-1 truncate hover:text-foreground">
                    <span className="truncate">{c.header}</span>
                    <span aria-hidden="true" className="shrink-0 text-code-xs">{sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : "↕"}</span>
                  </button>
                ) : (
                  <span className="block truncate">{c.header}</span>
                )}
                {resizable && (
                  <span
                    {...getHandleProps(c.id, () => headerCellRefs.current[c.id]?.getBoundingClientRect().width ?? c.width ?? 160)}
                    title="Drag to resize · double-click to reset"
                    className="group/grip absolute right-0 top-0 z-10 flex h-full w-3 cursor-col-resize touch-none select-none items-stretch justify-end outline-none"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "my-1 w-px rounded bg-transparent transition-colors",
                        "group-hover/col:bg-border group-hover/grip:!bg-ring group-focus-visible/grip:!bg-ring",
                      )}
                    />
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Body rowgroup — the virtualized scroll viewport (or a loading/empty state). A DEFINITE height
          is load-bearing: the virtualizer measures the scroll element's clientHeight to size the window,
          so an unbounded body would render every row. "fill" satisfies this too — a `flex-1 min-h-0`
          item inside a height-constrained parent resolves to a definite clientHeight. */}
      <div
        ref={scrollRef}
        role="rowgroup"
        className={cn("relative overflow-auto", height === "fill" && "min-h-0 flex-1")}
        style={height === "fill" ? undefined : { height }}
        onScroll={(e) => { if (headerScrollRef.current) headerScrollRef.current.scrollLeft = e.currentTarget.scrollLeft; }}
      >
        {loading ? (
          <div className="flex h-full items-center justify-center py-10"><LoadingState block label="Loading…" /></div>
        ) : tableRows.length === 0 ? (
          <div className="flex h-full items-center justify-center py-10">
            {emptyState ?? <EmptyState title="No records" description="Nothing to show here yet." />}
          </div>
        ) : (
        <div style={{ height: totalSize, position: "relative", width: "100%" }}>
          {virtualRows.map((vr) => {
            const r = tableRows[vr.index];
            return (
              <div
                key={r.id}
                role="row"
                aria-rowindex={vr.index + 2 /* header is 1 */}
                data-rowindex={vr.index}
                className="absolute left-0 top-0 flex w-full items-stretch border-b border-border/60 hover:bg-muted/30"
                style={{ height: vr.size, transform: `translateY(${vr.start}px)` }}
              >
                {r.getVisibleCells().map((cell, ci) => {
                  const col = columns[ci];
                  const isActive = active.row === vr.index && active.col === ci;
                  return (
                    <div
                      key={cell.id}
                      role="gridcell"
                      aria-colindex={ci + 1}
                      data-colindex={ci}
                      ref={isActive ? focusActiveCell : undefined}
                      tabIndex={isActive ? 0 : -1}
                      onFocus={() => { if (!isActive) setActive({ row: vr.index, col: ci }); }}
                      onDoubleClick={onCellActivate ? () => onCellActivate(r.id, col.id) : undefined}
                      style={colStyle(col)}
                      className={cn(
                        "min-w-0 truncate px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        col.align && ALIGN[col.align],
                      )}
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        )}
      </div>
    </div>
  );
}
