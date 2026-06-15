import { useState } from 'react'
import { useLocation, useParams } from 'react-router'
import { cn } from '@nomik/ui'
import { useWorkspacePath } from '../hooks/useWorkspacePath'
import { useViewTransitionNav } from '@/shared/hooks/useViewTransitionNav'
import { useUnifiedApprovals } from '@/features/agents/hooks/useApprovals'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { SURFACES, activeSurfaceFromPath, type SurfaceDef } from './surfaces'

// SHELL-AND-NAVIGATION.md v1.2 §2.B — the SURFACE RAIL (L1): the slim, always-
// visible "which surface" menu, rendered as icon + micro-label tiles (~76px). It
// is the daily nav; "within a surface" (Chat's channels, Manage's sections) lives
// in the L2 contextual pane, NEVER stacked here. One source of truth (`surfaces.ts`);
// active state is URL-derived so a tile stays lit as sub-routes nest (e.g.
// /c/<id>/t/<rid> still lights Chat). The full label is the tooltip (title=…).

const tileCls = (isActive: boolean) =>
  cn(
    'group relative flex flex-col items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-center transition-colors',
    isActive
      ? 'bg-signature-tint text-signature font-semibold'
      : 'text-foreground/75 hover:bg-accent hover:text-foreground',
  )

// Approval count → a corner dot/count on the tile (the rail is too slim for an
// inline badge). Destructive tone; hidden at 0.
function CornerBadge({ count }: { count: number }) {
  if (count <= 0) return null
  return (
    <span
      aria-label={`${count} pending`}
      className="absolute right-1 top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-label-xs font-semibold tabular-nums text-destructive-foreground"
    >
      {count > 9 ? '9+' : count}
    </span>
  )
}

// `section` splits the registry across the rail: 'main' (the visible surfaces +
// ⋯More + dynamic Needs-you) scrolls in the rail body; 'pinned' (Suite · Manage)
// is rendered by SidebarChrome at the rail floor, above the profile.
export function SurfaceList({ onNavigate, section = 'main' }: { onNavigate?: () => void; section?: 'main' | 'pinned' }) {
  const ws = useWorkspacePath()
  const { wsId: routeWsId = '' } = useParams()
  // Outside a workspace route (the account shell — orgs/members/account) there's
  // no :wsId, so the rail resolves to the ACTIVE workspace: its tiles point back
  // into the space you were last in. Reactive (useActiveWorkspaceId) so it
  // repaints if the active space changes. Inside a workspace route the param wins.
  const activeWsId = useActiveWorkspaceId()
  const wsId = routeWsId || activeWsId || ''
  const { pathname } = useLocation()
  const active = activeSurfaceFromPath(pathname)
  // Native <a> + hover-prefetch keeps the route chunk warm; `go` handles the SPA
  // nav + view transition and closes the mobile drawer on a same-tab click.
  const go = useViewTransitionNav(onNavigate)
  const [moreOpen, setMoreOpen] = useState(false)

  // Single attention badge for approvals — useUnifiedApprovals folds both ledgers
  // (connector-gate holds + hire/workflow approvals) into one count, so there's
  // one place to look. (Standing Grants now live in Manage › Grants & mandates.)
  const { pendingCount: approvalsPending } = useUnifiedApprovals()

  // Progressive disclosure (03-scale frame 09): a solo PRIVATE space hides the
  // team/governance/monetization surfaces (Approvals/Suite) — they happen
  // inline or via Manage there. Team/org spaces show the full set.
  const { data: workspaces } = useMyWorkspaces()
  const isPersonal = workspaces?.find((w) => w.id === wsId)?.kind === 'personal'

  // No workspace to scope to (a cold deep-link to an account page before any
  // space was visited) — render nothing rather than `/workspaces//…` dead tiles.
  // The topbar switcher is still there to pick a space; selecting one repaints.
  if (!wsId) return null

  const show = (s: SurfaceDef) => !(isPersonal && s.teamOnly)
  const visible = SURFACES.filter((s) => s.placement === 'visible' && show(s))
  const more = SURFACES.filter((s) => s.placement === 'more' && show(s))
  const needs = SURFACES.filter((s) => s.placement === 'needsYou' && show(s))
  const pinned = SURFACES.filter((s) => s.placement === 'pinned' && show(s))

  const renderTile = (s: SurfaceDef) => {
    const to = s.to(ws, wsId)
    const isActive = active === s.key
    const IconCmp = s.icon
    return (
      <a
        key={s.key}
        href={to}
        onClick={go(to)}
        onMouseEnter={() => void s.prefetch()}
        onFocus={() => void s.prefetch()}
        className={tileCls(isActive)}
        aria-current={isActive ? 'page' : undefined}
        data-testid={`surface-${s.key}`}
        title={s.label}
      >
        <IconCmp className="h-5 w-5 shrink-0" />
        <span className="w-full truncate text-label-xs font-medium leading-none">{s.label}</span>
        {s.key === 'approvals' && <CornerBadge count={approvalsPending} />}
      </a>
    )
  }

  // 'pinned' zone — Suite · Manage. Rendered by SidebarChrome at the rail floor.
  if (section === 'pinned') {
    if (pinned.length === 0) return null
    return (
      <nav aria-label="Workspace utilities" className="flex shrink-0 flex-col gap-1 px-1.5">
        {pinned.map(renderTile)}
      </nav>
    )
  }

  // 'main' zone — the ≤6 visible surfaces + ⋯More + a dynamic Needs-you (Approvals
  // only when >0). Progressive disclosure (03-scale f09) hides team-only surfaces
  // in a solo PRIVATE space.
  return (
    <nav aria-label="Workspace surfaces" className="flex shrink-0 flex-col gap-1 px-1.5 py-1">
      {visible.map(renderTile)}
      {more.length > 0 && (
        <>
          <button
            type="button"
            data-testid="more-menu"
            onClick={() => setMoreOpen((o) => !o)}
            aria-expanded={moreOpen}
            title="More surfaces"
            className={tileCls(false)}
          >
            <span className="grid h-5 w-5 shrink-0 place-items-center text-lg leading-none">⋯</span>
            <span className="w-full truncate text-label-xs font-medium leading-none">More</span>
          </button>
          {moreOpen && more.map(renderTile)}
        </>
      )}

      {needs.length > 0 && approvalsPending > 0 && (
        <div data-testid="needs-you" className="mt-1 flex flex-col gap-1 border-t border-border pt-2">
          {needs.map(renderTile)}
        </div>
      )}
    </nav>
  )
}
