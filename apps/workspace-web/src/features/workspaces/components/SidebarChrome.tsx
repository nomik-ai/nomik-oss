import { useLocation } from 'react-router'
import { cn, NomikMark } from '@nomik/ui'
import { SurfaceList } from './SurfaceList'
import { ContextualPane } from './ContextualPane'
import { hasContextualPane } from './surfaces'
import { ProfileMenu } from '@/features/auth/components/ProfileMenu'
import { useResizableWidth } from '@/shared/hooks/useResizableWidth'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'

// SHELL-AND-NAVIGATION.md v1.3 §2.B — the workspace sidebar:
//
//   L1 — SURFACE RAIL  (slim ~76px, icon + micro-label, ALWAYS): the brand mark,
//        the "which surface" menu (SurfaceList), the pinned utilities (Suite ·
//        Manage), and the single account home at the floor. It never carries a
//        within-surface list, so it can't read as a second channel sidebar.
//
//   L2 — CONTEXTUAL PANE (wide, resizable, CONDITIONAL): rendered only when the
//        active surface owns a chrome sub-nav — Manage → its sections, a surface
//        with `views` → quick-links. It COLLAPSES otherwise: Chat owns its channel
//        list inside its own content (not here, to avoid a duplicate), and flat
//        surfaces (Goals/Board/Cost…) get the full content width.
//
// Org + space switching live in the topbar (WorkspaceShell → WorkspaceSwitcher) —
// there is no separate org rail (removed v1.4) — so this component is purely the
// surface rail (L1) + the optional contextual pane (L2).
export function SidebarChrome({ className, onNavigate }: { className?: string; onNavigate?: () => void }) {
  const { pathname } = useLocation()
  const showPane = hasContextualPane(pathname)

  // Only the L2 pane is resizable; L1 is a fixed icon rail. Default 240, floor 200,
  // ceiling 340. Width persists per browser via STORAGE_KEYS.sidebarWidth.
  const pane = useResizableWidth(240, { min: 200, max: 340, edge: 'right', storageKey: STORAGE_KEYS.sidebarWidth })

  return (
    <div className={cn('relative flex h-full min-h-0 shrink-0 bg-sidebar text-sidebar-foreground', className)}>
      {/* ── L1 · SURFACE RAIL ───────────────────────────────────────────────── */}
      <div data-testid="surface-rail" className="flex w-[76px] shrink-0 flex-col min-h-0 pb-3 pt-3">
        {/* Brand — the compact mark (the wordmark is too wide for a 76px rail). */}
        <div className="shrink-0 flex items-center justify-center pb-3 grain-hero">
          <NomikMark size={24} />
        </div>
        {/* The surface menu — scrolls on its own if it ever overflows. */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SurfaceList section="main" onNavigate={onNavigate} />
        </div>
        {/* Pinned utilities (Suite · Manage) — the rail floor, above the account. */}
        <div className="shrink-0 border-t border-border pt-2">
          <SurfaceList section="pinned" onNavigate={onNavigate} />
        </div>
        {/* The single account home — avatar only at this width. */}
        <div className="mt-2 shrink-0 border-t border-border px-1.5 pt-2">
          <ProfileMenu placement="top" dense />
        </div>
      </div>

      {/* ── L2 · CONTEXTUAL PANE (only when the active surface owns a sub-nav) ── */}
      {showPane && (
        <div style={{ width: pane.width }} className="relative flex shrink-0 flex-col min-h-0 border-l border-border">
          <ContextualPane onNavigate={onNavigate} />

          {/* Resize handle — straddles the pane/content seam. Desktop only. */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            onPointerDown={pane.onPointerDown}
            onPointerMove={pane.onPointerMove}
            onPointerUp={pane.onPointerUp}
            className="absolute inset-y-0 right-0 z-sticky -mr-0.5 hidden w-1.5 cursor-col-resize transition-colors hover:bg-primary/50 md:block"
          />
        </div>
      )}
    </div>
  )
}
