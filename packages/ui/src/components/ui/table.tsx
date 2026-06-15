import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "../../utils/cn"
import { useColumnResize, type ColumnResizeHandleProps } from "../../hooks/use-column-resize"

// Resize wiring for native <table>: the Table seeds + applies widths via a <colgroup> over a
// table-layout:fixed table, and exposes the grip factory through context so each TableHead can mount its
// own grip (keyed by its live cellIndex — zero per-column props for the consumer).
interface TableResizeContextValue {
  getHandleProps: (columnId: string, getStartWidth: () => number) => ColumnResizeHandleProps
}
const TableResizeContext = React.createContext<TableResizeContextValue | null>(null)

const tableVariants = cva(
  "w-full caption-bottom text-sm",
  {
    variants: {
      variant: {
        default: "",
        striped: "[&_tbody_tr:nth-child(even)]:bg-muted/50",
        bordered: "border border-border",
      },
      size: {
        sm: "text-xs",
        default: "text-sm",
        lg: "text-base",
      }
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface TableProps
  extends React.HTMLAttributes<HTMLTableElement>,
    VariantProps<typeof tableVariants> {
  /** Enable drag-to-resize columns. Each TableHead grows a grip on its right edge; ←/→ nudge, double-click
   *  resets. Switches the table to a measured-then-fixed layout — no per-column props needed. */
  resizable?: boolean
  /** When `resizable`, persist column widths under this localStorage key. */
  storageKey?: string
  /** Minimum column width in px (default 64). */
  minColumnWidth?: number
}

const Table = React.forwardRef<HTMLTableElement, TableProps>(
  ({ resizable, ...props }, ref) =>
    // Branch to a subcomponent so the resize hook is only ever called (unconditionally) when enabled.
    resizable ? <ResizableTable ref={ref} {...props} /> : <PlainTable ref={ref} {...props} />,
)
Table.displayName = "Table"

const PlainTable = React.forwardRef<HTMLTableElement, Omit<TableProps, "resizable">>(
  ({ className, variant, size, storageKey: _sk, minColumnWidth: _mcw, ...props }, ref) => (
    <div className="relative w-full overflow-auto">
      <table ref={ref} className={cn(tableVariants({ variant, size }), className)} {...props} />
    </div>
  )
)
PlainTable.displayName = "PlainTable"

const ResizableTable = React.forwardRef<HTMLTableElement, Omit<TableProps, "resizable">>(
  ({ className, variant, size, storageKey, minColumnWidth = 64, style, children, ...props }, ref) => {
    const innerRef = React.useRef<HTMLTableElement | null>(null)
    const setRef = (el: HTMLTableElement | null) => {
      innerRef.current = el
      if (typeof ref === "function") ref(el)
      else if (ref) (ref as React.MutableRefObject<HTMLTableElement | null>).current = el
    }
    const { widths, getHandleProps, seedWidths } = useColumnResize({ storageKey, minWidth: minColumnWidth })
    const [colCount, setColCount] = React.useState(0)
    const [seeded, setSeeded] = React.useState(false)

    // Measure header columns while still auto-layout, seed their natural widths, then flip to a
    // <colgroup>-driven table-layout:fixed. A column-count change re-measures from auto (preserving any
    // existing override). useLayoutEffect runs before paint, so the auto→fixed swap never flashes.
    React.useLayoutEffect(() => {
      const tbl = innerRef.current
      if (!tbl) return
      const cells = tbl.querySelectorAll<HTMLTableCellElement>(
        ":scope > thead > tr:first-child > th, :scope > thead > tr:first-child > td",
      )
      const n = cells.length
      if (n === 0) return
      if (n !== colCount) {
        setColCount(n)
        setSeeded(false)
        return
      }
      if (!seeded) {
        const measured: Record<string, number> = {}
        cells.forEach((c, i) => { measured[String(i)] = Math.round(c.getBoundingClientRect().width) })
        seedWidths(measured) // fills only un-set columns — user/stored overrides survive
        setSeeded(true)
      }
    })

    const totalWidth = React.useMemo(() => {
      let sum = 0
      for (let i = 0; i < colCount; i += 1) sum += widths[String(i)] ?? 0
      return sum
    }, [widths, colCount])

    const ctx = React.useMemo<TableResizeContextValue>(() => ({ getHandleProps }), [getHandleProps])

    return (
      <TableResizeContext.Provider value={ctx}>
        <div className="relative w-full overflow-auto">
          <table
            ref={setRef}
            className={cn(tableVariants({ variant, size }), "[&_td]:overflow-hidden [&_th]:overflow-hidden", className)}
            style={{ ...style, tableLayout: seeded ? "fixed" : "auto", width: seeded && totalWidth > 0 ? totalWidth : undefined }}
            {...props}
          >
            {seeded && colCount > 0 && (
              <colgroup>
                {Array.from({ length: colCount }, (_, i) => {
                  const w = widths[String(i)]
                  return <col key={i} style={w ? { width: w } : undefined} />
                })}
              </colgroup>
            )}
            {children}
          </table>
        </div>
      </TableResizeContext.Provider>
    )
  }
)
ResizableTable.displayName = "ResizableTable"

const TableHeader = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <thead ref={ref} className={cn("[&_tr]:border-b", className)} {...props} />
))
TableHeader.displayName = "TableHeader"

const TableBody = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tbody
    ref={ref}
    className={cn("[&_tr:last-child]:border-0", className)}
    {...props}
  />
))
TableBody.displayName = "TableBody"

const TableFooter = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tfoot
    ref={ref}
    className={cn(
      "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
      className
    )}
    {...props}
  />
))
TableFooter.displayName = "TableFooter"

const TableRow = React.forwardRef<
  HTMLTableRowElement,
  React.HTMLAttributes<HTMLTableRowElement> & {
    selected?: boolean
    clickable?: boolean
  }
>(({ className, selected, clickable, ...props }, ref) => (
  <tr
    ref={ref}
    className={cn(
      "border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted",
      selected && "bg-muted",
      clickable && "cursor-pointer hover:bg-muted/80",
      className
    )}
    data-state={selected ? "selected" : undefined}
    {...props}
  />
))
TableRow.displayName = "TableRow"

const TableHead = React.forwardRef<
  HTMLTableCellElement,
  React.ThHTMLAttributes<HTMLTableCellElement> & {
    sortable?: boolean
    sorted?: "asc" | "desc" | false
  }
>(({ className, sortable, sorted, children, ...props }, ref) => {
  const resize = React.useContext(TableResizeContext)
  const thRef = React.useRef<HTMLTableCellElement | null>(null)
  const setRef = (el: HTMLTableCellElement | null) => {
    thRef.current = el
    if (typeof ref === "function") ref(el)
    else if (ref) (ref as React.MutableRefObject<HTMLTableCellElement | null>).current = el
  }
  // The grip is keyed by the cell's live column index (its <colgroup> col) — read from the DOM so it
  // needs no per-column prop and stays correct if columns shift.
  const [colIndex, setColIndex] = React.useState<number | null>(null)
  React.useLayoutEffect(() => {
    if (!resize) return
    const idx = thRef.current?.cellIndex
    if (typeof idx === "number" && idx >= 0 && idx !== colIndex) setColIndex(idx)
  })
  return (
    <th
      ref={setRef}
      className={cn(
        "h-[var(--table-header-height)] px-4 text-left align-middle font-medium text-muted-foreground [&:has([role=checkbox])]:pr-0",
        sortable && "cursor-pointer select-none hover:text-foreground",
        resize && "group/th relative",
        className
      )}
      {...props}
    >
      <div className={cn("flex items-center gap-2", sortable && "group")}>
        {children}
        {sortable && (
          <div className="flex flex-col opacity-50 group-hover:opacity-100 transition-opacity">
            {sorted === "asc" && <span className="text-xs">↑</span>}
            {sorted === "desc" && <span className="text-xs">↓</span>}
            {!sorted && <span className="text-xs opacity-30">↕</span>}
          </div>
        )}
      </div>
      {resize && colIndex != null && (
        <span
          {...resize.getHandleProps(String(colIndex), () => thRef.current?.getBoundingClientRect().width ?? 120)}
          title="Drag to resize · double-click to reset"
          className="group/grip absolute right-0 top-0 z-10 flex h-full w-3 cursor-col-resize touch-none select-none items-stretch justify-end outline-none"
        >
          <span
            aria-hidden="true"
            className={cn(
              "my-1.5 w-px rounded bg-transparent transition-colors",
              "group-hover/th:bg-border group-hover/grip:!bg-ring group-focus-visible/grip:!bg-ring",
            )}
          />
        </span>
      )}
    </th>
  )
})
TableHead.displayName = "TableHead"

const TableCell = React.forwardRef<
  HTMLTableCellElement,
  React.TdHTMLAttributes<HTMLTableCellElement> & {
    numeric?: boolean
  }
>(({ className, numeric, ...props }, ref) => (
  <td
    ref={ref}
    className={cn(
      "p-4 align-middle [&:has([role=checkbox])]:pr-0",
      numeric && "text-right font-mono",
      className
    )}
    {...props}
  />
))
TableCell.displayName = "TableCell"

const TableCaption = React.forwardRef<
  HTMLTableCaptionElement,
  React.HTMLAttributes<HTMLTableCaptionElement>
>(({ className, ...props }, ref) => (
  <caption
    ref={ref}
    className={cn("mt-4 text-sm text-muted-foreground", className)}
    {...props}
  />
))
TableCaption.displayName = "TableCaption"

// Empty state for tables
const TableEmpty = React.forwardRef<
  HTMLTableRowElement,
  React.HTMLAttributes<HTMLTableRowElement> & {
    colSpan?: number
    icon?: React.ReactNode
    title?: string
    description?: string
  }
>(({ className, colSpan = 1, icon, title = "No data", description = "No data available", ...props }, ref) => (
  <tr ref={ref} className={cn("hover:bg-transparent", className)} {...props}>
    <td colSpan={colSpan} className="h-24 text-center">
      <div className="flex flex-col items-center gap-2 text-muted-foreground">
        {icon && <div className="w-8 h-8 opacity-50">{icon}</div>}
        <div>
          <div className="font-medium">{title}</div>
          <div className="text-sm">{description}</div>
        </div>
      </div>
    </td>
  </tr>
))
TableEmpty.displayName = "TableEmpty"

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
  TableEmpty,
  tableVariants
}
