import { useResizablePanel } from '../hooks/useResizablePanel'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { ThreadPanel, type ThreadPanelProps } from './ThreadPanel'

// The thread side region: a drag-to-resize column at md+ (persisted width), a full-screen sheet below
// md. Encapsulates the resize handle + width so the layout stays a thin orchestrator.
export function ThreadPane(props: ThreadPanelProps) {
  const { width, elRef, onPointerDown, onKeyDown, reset } = useResizablePanel({
    storageKey: STORAGE_KEYS.threadWidth,
    defaultWidth: 480,
    min: 360,
    max: 760,
  })
  return (
    <>
      {/* Below md the panel is a full-screen sheet over the channel; tapping the backdrop closes it.
          T5: route through --overlay so the wash flips to a warm-brown tint on cream under
          [data-theme="light"] (was hardcoded black-alpha = invisible on dark canvas only). */}
      <div className="md:hidden absolute inset-0 z-modal-backdrop bg-overlay" onClick={props.onClose} />
      {/* md+ only: a draggable divider between the channel and the thread panel. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize thread panel (drag, arrow keys, or double-click to reset)"
        aria-valuenow={width}
        aria-valuemin={360}
        aria-valuemax={760}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        onDoubleClick={reset}
        className="hidden md:block w-1.5 shrink-0 cursor-col-resize bg-border transition-colors hover:bg-primary/50 active:bg-primary focus-visible:bg-primary focus-visible:outline-none"
      />
      <div
        ref={elRef}
        style={{ ['--thread-w' as string]: `${width}px` }}
        className="absolute inset-0 z-modal bg-background md:static md:z-auto md:shrink-0 md:w-[var(--thread-w)]"
      >
        <ThreadPanel {...props} />
      </div>
    </>
  )
}
