import { useLocation, useParams } from 'react-router'
import { LevelChip } from '@nomik/ui'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'
import { levelOf } from '../lib/workspaceGroups'
import { surfaceLabelFromPath } from './surfaces'

// SHELL-AND-NAVIGATION.md v1.4 — the topbar breadcrumb reads the WITHIN-space
// location only: `[level] Surface`. Org + space are no longer repeated here — the
// org/space switcher sits right beside it in the topbar, so this stays lean and
// never double-encodes the location. The per-surface detail (e.g. `#general`)
// rides the WorkspaceShell `title` slot next to this.
export function WorkspaceBreadcrumb() {
  const { wsId = '' } = useParams()
  const { pathname } = useLocation()
  const { data: workspaces } = useMyWorkspaces()
  const active = workspaces?.find((w) => w.id === wsId)
  // No chip while the roster loads — a missing crumb beats a wrong one.
  if (!active) return null

  const surface = surfaceLabelFromPath(pathname)

  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5">
      <LevelChip level={levelOf(active.kind)} />
      <span className="min-w-0 truncate text-sm font-medium text-foreground" aria-current="page">
        {surface ?? active.name}
      </span>
    </nav>
  )
}
