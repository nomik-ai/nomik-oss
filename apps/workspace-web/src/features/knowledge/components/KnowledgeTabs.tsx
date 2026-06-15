import { NavLink, useParams } from 'react-router'
import { cn } from '@nomik/ui'

// SHELL-AND-NAVIGATION.md §1/D1 + §2.E — Knowledge has only two peer views
// (Articles · Promotion queue), so they belong as IN-CONTENT tabs, not an L2
// sidebar pane (a dedicated column for two tabs wastes the width and adds a nav
// layer). The L2 pane is reserved for rich master-lists (Chat channels · Manage
// sections). One shared strip so both list pages stay in sync.
const tab = ({ isActive }: { isActive: boolean }) =>
  cn(
    '-mb-px inline-flex h-9 items-center border-b-2 px-1 text-sm transition-colors',
    isActive
      ? 'border-signature text-signature font-semibold'
      : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground',
  )

export function KnowledgeTabs() {
  const { wsId = '' } = useParams()
  const base = `/workspaces/${wsId}/knowledge`
  return (
    <nav aria-label="Knowledge views" className="mb-6 flex items-center gap-6 border-b border-border">
      <NavLink to={base} end className={tab}>
        Articles
      </NavLink>
      <NavLink to={`${base}/review`} className={tab}>
        Promotion queue
      </NavLink>
    </nav>
  )
}
