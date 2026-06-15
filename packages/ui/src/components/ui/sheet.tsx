// Sheet — the docked side-panel primitive (the drawer @nomik/ui was missing). Generalizes the proven
// records "side peek" (features/records/components/RecordDetailDrawer): a portal-rendered panel docked to
// an edge of the viewport that comes in two temperaments —
//   • mode="peek"  — NON-MODAL: no overlay, no focus trap, the surface behind stays live AND interactive
//     (click another row → the peek switches). Esc / ✕ close. This is the everyday show/edit panel.
//   • mode="modal" — a scrim-backed drawer: overlay dims the page, an outside-click or Esc closes, focus
//     moves into the panel and restores to the invoker on close. The mobile/contextual temperament.
// Either temperament can be `resizable` (drag the docking edge; width persists per `resizeStorageKey`) and
// can go `fullscreen` (fills the app panel — the "open as full page" affordance, owned by the host).
//
// This is deliberately NOT Radix Dialog: a non-modal, list-stays-live peek needs no focus trap / scroll
// lock, and an Esc that yields to a stacked dialog/popover or an open inline editor — control Radix's modal
// model fights. (For a hard-trapped modal, reach for <Dialog> instead.) Mount-on-open / unmount-on-close,
// matching the records peek; the parent owns whether it's in the tree.
import * as React from "react"
import { createPortal } from "react-dom"
import { Maximize2, Minimize2, X } from "lucide-react"
import { cn } from "../../utils/cn"

export type SheetSide = "right" | "left"
export type SheetMode = "peek" | "modal"

export interface SheetProps {
  /** Accessible name for the panel (role="dialog"). REQUIRED — a dialog with no name is invisible to AT. */
  label: string
  /** "peek" (non-modal, surface stays live) | "modal" (scrim, outside-click closes). Default "peek". */
  mode?: SheetMode
  /** Which edge the panel docks to. Default "right". */
  side?: SheetSide
  /** Resting width in px (ignored when `fullscreen`). Default 480. A resized width overrides this. */
  width?: number
  /** Enable drag-to-resize on the docking edge (←/→ nudge, double-click reset). */
  resizable?: boolean
  /** When `resizable`, persist the chosen width under this localStorage key (e.g. per resource type). */
  resizeStorageKey?: string
  minWidth?: number
  maxWidth?: number
  /** Fill the app panel instead of docking at `width` — the "open as full page" mode (host-controlled). */
  fullscreen?: boolean
  /** Close affordance. Wired to ✕, Esc, and (modal) the overlay click. */
  onClose: () => void
  className?: string
  children: React.ReactNode
}

const DEFAULT_WIDTH = 480
const clampWidth = (w: number, min: number, max: number) => Math.max(min, Math.min(max, w))

function readStoredWidth(key: string | undefined): number | null {
  if (!key || typeof window === "undefined") return null
  const raw = window.localStorage.getItem(`nomik.sheet.w.${key}`)
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) ? n : null
}

export function Sheet({
  label,
  mode = "peek",
  side = "right",
  width = DEFAULT_WIDTH,
  resizable = false,
  resizeStorageKey,
  minWidth = 360,
  maxWidth = 920,
  fullscreen = false,
  onClose,
  className,
  children,
}: SheetProps) {
  const panelRef = React.useRef<HTMLDivElement | null>(null)
  const [resized, setResized] = React.useState<number | null>(() => readStoredWidth(resizeStorageKey))
  const liveWidth = clampWidth(resized ?? width, minWidth, maxWidth)

  // Capture the invoker DURING RENDER (useState initializer runs before any effect / the focus-into-panel
  // below), so it's the element that actually opened the panel — not the panel itself once focus has moved.
  const [invoker] = React.useState<HTMLElement | null>(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  )
  // Focus the panel on open (so Esc/keys land here); restore focus to the invoker on close — standard
  // dialog a11y even for a non-modal peek. A detached invoker (a virtualized row scrolled away) makes the
  // restore a harmless no-op.
  React.useEffect(() => {
    panelRef.current?.focus()
    return () => invoker?.focus()
  }, [invoker])

  // Tie any in-flight drag listeners to the component lifecycle: if the Sheet unmounts mid-drag (route
  // change, the row vanishes, onClose fires elsewhere), abort so they can't fire setState on an unmounted
  // tree or leak on window.
  const dragAbort = React.useRef<AbortController | null>(null)
  React.useEffect(() => () => dragAbort.current?.abort(), [])

  // Esc closes — except (a) while typing in an editor (its own Escape wins) and (b) when the key is aimed at
  // ANOTHER layer stacked above this panel (a modal dialog / popover consumes Esc alone). Lifted verbatim
  // from the records peek, which proved this is the only Esc model that doesn't fight inline editing.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return
      const t = e.target as HTMLElement | null
      if (t?.closest('input, textarea, select, [contenteditable="true"]')) return
      const layer = t?.closest('[role="dialog"], [role="alertdialog"]')
      if (layer && layer !== panelRef.current) return
      onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  // Drag-to-resize on the docking edge. A right-docked panel grows as the pointer moves left; left-docked
  // grows as it moves right. Commit to localStorage on release so the width survives reopen.
  const onResizeStart = (e: React.PointerEvent) => {
    if (!resizable || fullscreen) return
    e.preventDefault()
    const startX = e.clientX
    const startW = liveWidth
    dragAbort.current?.abort() // never run two drags at once
    const ac = new AbortController()
    dragAbort.current = ac
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX
      setResized(clampWidth(side === "right" ? startW - dx : startW + dx, minWidth, maxWidth))
    }
    const onUp = () => {
      ac.abort() // removes both listeners via their shared signal
      if (resizeStorageKey && typeof window !== "undefined") {
        window.localStorage.setItem(`nomik.sheet.w.${resizeStorageKey}`, String(clampWidth(panelRef.current?.getBoundingClientRect().width ?? startW, minWidth, maxWidth)))
      }
    }
    window.addEventListener("pointermove", onMove, { signal: ac.signal })
    window.addEventListener("pointerup", onUp, { signal: ac.signal })
  }
  const onResizeKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault()
      const step = e.shiftKey ? 32 : 8
      const grow = (side === "right") === (e.key === "ArrowLeft")
      const next = clampWidth(liveWidth + (grow ? step : -step), minWidth, maxWidth)
      setResized(next)
      if (resizeStorageKey && typeof window !== "undefined") window.localStorage.setItem(`nomik.sheet.w.${resizeStorageKey}`, String(next))
    }
  }

  const dockEdge = side === "right" ? "right-[10px]" : "left-[10px]"
  const slideIn = side === "right" ? "slide-in-from-right-4" : "slide-in-from-left-4"
  // top-[58px] = the shell's h-12 topbar + the main panel's 10px chrome margin — the panel docks WITHIN the
  // app panel's vertical bounds (Notion-style), never over the topbar controls.
  const panel = (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal={mode === "modal"}
      aria-label={label}
      tabIndex={-1}
      style={fullscreen ? undefined : { width: `min(${liveWidth}px, calc(100vw - 20px))` }}
      className={cn(
        "fixed z-40 flex flex-col rounded-[9px] border border-border bg-popover text-foreground shadow-xl outline-none animate-in fade-in-0 duration-200",
        slideIn,
        fullscreen ? "inset-x-[10px] top-[58px] bottom-[10px]" : cn("top-[58px] bottom-[10px]", dockEdge),
        className,
      )}
    >
      {resizable && !fullscreen && (
        <span
          role="separator"
          aria-label="Resize panel"
          aria-orientation="vertical"
          tabIndex={0}
          onPointerDown={onResizeStart}
          onKeyDown={onResizeKey}
          onDoubleClick={() => { setResized(null); if (resizeStorageKey && typeof window !== "undefined") window.localStorage.removeItem(`nomik.sheet.w.${resizeStorageKey}`) }}
          title="Drag to resize · double-click to reset"
          className={cn(
            "group/grip absolute top-0 z-10 flex h-full w-3 cursor-col-resize touch-none select-none items-stretch outline-none",
            side === "right" ? "-left-1.5 justify-start" : "-right-1.5 justify-end",
          )}
        >
          <span aria-hidden className="my-2 w-px rounded bg-transparent transition-colors group-hover/grip:bg-ring group-focus-visible/grip:bg-ring" />
        </span>
      )}
      {children}
    </div>
  )

  return createPortal(
    mode === "modal" ? (
      <>
        <div
          aria-hidden
          onClick={onClose}
          className="fixed inset-0 z-40 bg-overlay backdrop-blur-sm animate-in fade-in-0 duration-200"
        />
        {panel}
      </>
    ) : (
      panel
    ),
    document.body,
  )
}

// ── Composition helpers — a consistent header / body / footer so every Sheet reads the same ──────────────
export function SheetHeader({ title, onClose, onToggleFullscreen, fullscreen, actions, className }: {
  title: React.ReactNode
  onClose: () => void
  onToggleFullscreen?: () => void
  fullscreen?: boolean
  /** Extra header controls (rendered left of the expand/close buttons). */
  actions?: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn("flex shrink-0 items-start gap-2 px-4 pb-2 pt-3.5", className)}>
      <h2 className="min-w-0 flex-1 truncate text-base font-semibold leading-7">{title}</h2>
      {actions}
      {onToggleFullscreen && (
        <button
          type="button" onClick={onToggleFullscreen}
          title={fullscreen ? "Collapse to side panel" : "Open as full page"}
          aria-label={fullscreen ? "Collapse to side panel" : "Open as full page"}
          className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          {fullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
        </button>
      )}
      <button
        type="button" onClick={onClose} title="Close" aria-label="Close"
        className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        <X className="size-4" />
      </button>
    </div>
  )
}

export function SheetBody({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn("min-h-0 flex-1 overflow-y-auto px-4 pb-4", className)}>{children}</div>
}

export function SheetFooter({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn("flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3", className)}>{children}</div>
}
