import { Link, useLocation, useParams } from 'react-router'
import { Building2, ChevronRight, User, Users, type LucideIcon } from 'lucide-react'
import { Icon } from '@nomik/ui'
import { useMyOrgs } from '@/features/organizations/hooks/useOrganizations'
import { accountBreadcrumb, type AccountArea } from '../lib/accountBreadcrumb'

// SHELL-AND-NAVIGATION.md v1.4 — the topbar location read-out for the ACCOUNT
// shell (organizations · members · account). Those pages span workspaces (no
// :wsId), so WorkspaceBreadcrumb self-blanks; AccountLayout passes this in via
// WorkspaceShell's `breadcrumb` slot, so the topbar always says where you are.
// The crumb shape is decided by the pure `accountBreadcrumb` deriver (gated); the
// org name on a detail page is read from the SAME cached orgs list the topbar
// switcher already loaded (useMyOrgs → ['orgs']) — a cache hit, no extra fetch.

const AREA_ICON: Record<AccountArea, LucideIcon> = {
  organizations: Building2,
  members: Users,
  account: User,
}

export function AccountBreadcrumb() {
  const { pathname } = useLocation()
  const { orgId } = useParams()
  // Shared with the switcher (already in flight / cached), so this costs nothing.
  const { data: orgs } = useMyOrgs()

  const crumb = accountBreadcrumb(pathname, orgId, orgs?.find((o) => o.id === orgId)?.name)
  if (!crumb) return null

  if (crumb.kind === 'detail') {
    return (
      <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5">
        <Icon icon={Building2} size="xs" className="shrink-0 text-muted-foreground" />
        <Link
          to={crumb.parent.to}
          className="shrink-0 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          {crumb.parent.label}
        </Link>
        <Icon icon={ChevronRight} size="xs" className="shrink-0 text-muted-foreground/60" aria-hidden="true" />
        <span className="min-w-0 truncate text-sm font-medium text-foreground" aria-current="page">
          {crumb.current}
        </span>
      </nav>
    )
  }

  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5">
      <Icon icon={AREA_ICON[crumb.area]} size="xs" className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate text-sm font-medium text-foreground" aria-current="page">
        {crumb.label}
      </span>
    </nav>
  )
}
