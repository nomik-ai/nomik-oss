import { NavLink } from 'react-router'
import { Icon, cn } from '@nomik/ui'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { SECTIONS, GROUPS } from './sections'

// SHELL-AND-NAVIGATION.md v1.2 §2.E — Manage's L2 contextual pane: its sections
// ARE the pane body (the surface rail L1 still shows the surfaces alongside).
// Extracted from ManageLayout so `ContextualPane` can render it for the active
// `manage` surface without ManageLayout having to push it through the shell.
// Sections are the single source of truth in `./sections.ts`.
export function ManageSubNav() {
  const ws = useWorkspacePath()
  return (
    <nav className="flex flex-col gap-0.5 px-2 py-3" aria-label="Manage sections">
      {GROUPS.map((group) => (
        <div key={group}>
          <div className="px-2 pb-1.5 pt-3 text-label-xs uppercase tracking-wider text-muted-foreground">
            {group}
          </div>
          {SECTIONS.filter((s) => s.group === group).map((s) => (
            <NavLink
              key={s.to}
              to={ws(s.to)}
              className={({ isActive }) =>
                cn(
                  'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors',
                  isActive
                    ? 'bg-signature-tint text-signature font-semibold'
                    : 'text-foreground/80 hover:bg-accent hover:text-foreground',
                )
              }
            >
              <Icon icon={s.icon} className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span>{s.label}</span>
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  )
}

export default ManageSubNav
