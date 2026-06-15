// next-UX (Lane C ask C2) — the space-level Voice surface. The shared VoicePage
// (numbers · place a call · recent calls) is also mounted inside Manage, which
// supplies its own chrome + scroll container; this thin wrapper gives the
// standalone /voice route the same WorkspaceShell rail + sidebar + page padding
// the other work surfaces (Cost/Fleet/Board) have, without VoicePage having to
// know which context it renders in.
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { VoicePage } from './VoicePage'

export function VoiceSurfacePage() {
  return (
    <WorkspaceShell subpath="voice">
      <div className="overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">
          <VoicePage />
        </div>
      </div>
    </WorkspaceShell>
  )
}
