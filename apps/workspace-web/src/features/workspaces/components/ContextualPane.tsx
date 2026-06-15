import { NavLink, useLocation } from 'react-router'
import { cn } from '@nomik/ui'
import { SURFACES, activeSurfaceFromPath } from './surfaces'
import { useWorkspacePath } from '../hooks/useWorkspacePath'
import { ManageSubNav } from '@/features/manage/ManageSubNav'

// SHELL-AND-NAVIGATION.md v1.3 §2.E — the L2 CONTEXTUAL PANE: the wide column owned
// by the active surface, rendered ONLY when that surface has a chrome sub-nav of its
// own (Manage → its sections; a surface with `views` → quick-links). It COLLAPSES
// otherwise (operator decision, 2026-06-11):
//   · Chat owns its channel list inside its OWN content (AgentMessagingLayout's
//     <aside>), so the pane must NOT render channels here — that was a duplicate.
//   · Goals/Board/Cost/Agenda have no sub-nav → no pane → the content takes the width.
// The org/space switcher is NOT here anymore — it lives in the topbar (one always-
// visible home), so the pane is purely the within-surface sub-nav. The predicate that
// decides whether this pane renders, `hasContextualPane`, lives in surfaces.ts.

export function ContextualPane({ onNavigate }: { onNavigate?: () => void }) {
  const { pathname } = useLocation()
  const ws = useWorkspacePath()
  const active = activeSurfaceFromPath(pathname)
  const surface = SURFACES.find((s) => s.key === active)

  if (active === 'manage') {
    return (
      <div data-testid="context-pane" className="flex h-full min-h-0 w-full flex-col overflow-y-auto">
        <ManageSubNav />
      </div>
    )
  }

  if (surface?.views && surface.views.length > 0) {
    return (
      <div data-testid="context-pane" className="flex h-full min-h-0 w-full flex-col overflow-y-auto">
        <nav aria-label={`${surface.label} views`} className="flex flex-col gap-0.5 px-2 py-3">
          <div className="px-2 pb-1.5 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {surface.label}
          </div>
          {surface.views.map((v) => {
            const to = v.to(ws)
            return (
              <NavLink
                key={to}
                to={to}
                end
                onClick={onNavigate}
                className={({ isActive }) =>
                  cn(
                    'rounded-md px-2.5 py-2 text-sm transition-colors',
                    isActive
                      ? 'bg-signature-tint text-signature font-semibold'
                      : 'text-foreground/80 hover:bg-accent hover:text-foreground',
                  )
                }
              >
                {v.label}
              </NavLink>
            )
          })}
        </nav>
      </div>
    )
  }

  // No chrome sub-nav for this surface → the pane collapses (SidebarChrome won't
  // even render the column, since hasContextualPane() returns false).
  return null
}
