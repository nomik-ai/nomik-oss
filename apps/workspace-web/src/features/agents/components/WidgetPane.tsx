import { X } from 'lucide-react'
import { Button, Icon } from '@nomik/ui'
import { BlockKitRenderer } from '@nomik/widgets/renderer'
import type { BlockKitDoc } from '@nomik/widgets/types'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { widgetBlockViews } from './widgets/widgetBlockViews'

// next-UX widget lane — the docked WidgetPane: a drag-to-resize right column at
// md+ (persisted width), a full-screen sheet below md. Mirrors ThreadPane's shell
// exactly (resize handle · mobile backdrop · a11y); the body just reuses the widget
// engine (BlockKitRenderer + the app's rich block views), so charts/graphs/diagrams
// that are cramped inline get room here. One right pane at a time — the messaging
// layout shows this OR the thread pane, never both.
//
// Read-only by design (no onAction): panel-surface kinds are display blocks
// (chart/graph/embed/diagram); interactive card.* widgets stay inline where their
// action routing lives.
export interface WidgetPaneProps {
  doc: BlockKitDoc
  onClose: () => void
}

export function WidgetPane({ doc, onClose }: WidgetPaneProps) {
  const { width, elRef, onPointerDown, onKeyDown, reset } = useResizablePanel({
    storageKey: STORAGE_KEYS.widgetWidth,
    defaultWidth: 520,
    min: 360,
    max: 880,
    cssVar: '--widget-w',
  })
  return (
    <>
      {/* Below md: full-screen sheet over the channel; tap the backdrop to close. */}
      <div className="md:hidden absolute inset-0 z-modal-backdrop bg-overlay" onClick={onClose} />
      {/* md+ only: draggable divider between the channel and the widget panel. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize widget panel (drag, arrow keys, or double-click to reset)"
        aria-valuenow={width}
        aria-valuemin={360}
        aria-valuemax={880}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        onDoubleClick={reset}
        className="hidden md:block w-1.5 shrink-0 cursor-col-resize bg-border transition-colors hover:bg-primary/50 active:bg-primary focus-visible:bg-primary focus-visible:outline-none"
      />
      <div
        ref={elRef}
        style={{ ['--widget-w' as string]: `${width}px` }}
        className="absolute inset-0 z-modal flex min-h-0 flex-col border-l border-border bg-background md:static md:z-auto md:shrink-0 md:w-[var(--widget-w)]"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
          <h2 className="truncate text-sm font-semibold">Widget</h2>
          <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Close widget panel" onClick={onClose}>
            <Icon icon={X} size="sm" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <BlockKitRenderer doc={doc} blockViews={widgetBlockViews} />
        </div>
      </div>
    </>
  )
}
