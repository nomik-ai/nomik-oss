// Agenda surface (A2) — the standalone /agenda route's thin shell. Same WorkspaceShell rail +
// sidebar + page padding as the other work surfaces (Voice/Cost/Board); AgendaView does the work.
// Wired into the nav via the surfaces.ts registry (SurfaceList) + the App.tsx route
// (this component is otherwise self-contained + renderable via /__preview).
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { AgendaView } from '../components/AgendaView'

export function AgendaSurfacePage() {
  const wsId = useActiveWorkspaceId()
  return (
    <WorkspaceShell subpath="agenda">
      <div className="overflow-y-auto">
        {wsId ? <AgendaView wsId={wsId} /> : null}
      </div>
    </WorkspaceShell>
  )
}
