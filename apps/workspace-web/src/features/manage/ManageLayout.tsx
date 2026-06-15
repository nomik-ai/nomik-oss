import { Outlet } from 'react-router'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'

// The workspace "Manage" area — the home for everything that used to force a
// jump to console-web (connectors, AI providers, members, …). Reuses
// WorkspaceShell so the rail + top bar stay identical to every other surface.
//
// SHELL-AND-NAVIGATION.md v1.2 §2.E — Manage's section nav now lives in the L2
// contextual pane, which `ContextualPane` derives from the active surface
// (manage → ManageSubNav). The surface rail (L1) stays visible alongside, so you
// can jump back to any surface while in Manage. Sections remain the single source
// of truth in `./sections.ts` (consumed by ManageSubNav + the Manage hub page).

export function ManageLayout() {
  return (
    <WorkspaceShell subpath="manage">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <Outlet />
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default ManageLayout
