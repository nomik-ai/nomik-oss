// The full-page Workspace IDE route (/workspaces/:wsId/files). Shares the workspacePanelStore with the slide-in
// panel, so files opened in either show up here. Deep-linkable via ?ws=<scope:id:path>. Adds the third
// pane the panel omits: a collapsible terminal attached to the current agent's container.
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { X, FolderTree, TerminalSquare, Boxes } from 'lucide-react'
import { Button, cn, Icon } from '@nomik/ui'
import { parseWsParam } from '@/shared/lib/workspacePath'
import { useWorkspacePanelStore } from '../stores/workspacePanelStore'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useChannelNavigation } from '@/features/agents/hooks/useChannelNavigation'
import { WorkspaceView } from './WorkspaceView'
import { WorkspaceTerminal } from './WorkspaceTerminal'
import { ContainerBrowser } from './ContainerBrowser'

export function WorkspaceIDE() {
  const [params] = useSearchParams()
  const { returnToChat } = useChannelNavigation()
  const openFile = useWorkspacePanelStore((s) => s.openFile)
  const closePanel = useWorkspacePanelStore((s) => s.close)
  const root = useWorkspacePanelStore((s) => s.root)
  const ws = params.get('ws') // URLSearchParams returns the already-decoded value

  const [showTerminal, setShowTerminal] = useState(false)
  const [showContainer, setShowContainer] = useState(false)
  // The terminal + container browser attach to an agent's container; only meaningful for an agent root.
  const agentId = root.scope === 'agent' ? root.id : null

  // The full page replaces the overlay panel — suppress it while we're here.
  useEffect(() => { closePanel() }, [closePanel])

  // Open any deep-linked file.
  useEffect(() => {
    const target = parseWsParam(ws)
    if (target) openFile(target)
  }, [ws, openFile])

  return (
    <WorkspaceShell subpath="files">
      <div className="flex min-h-0 flex-1 flex-col">
        {/* View header — sits UNDER the shared top bar, the same pattern as the board/approvals/
            workflows views, so the title + actions + close live in the view's own chrome rather
            than the global top bar. */}
        <div className="shrink-0 border-b border-border-highlight-soft px-4 py-2 flex items-center gap-2">
          <Icon icon={FolderTree} className="text-primary" />
          <span className="text-sm font-semibold">Files</span>
          <div className="flex-1" />
          <Button
            variant="ghost"
            size="sm"
            className={cn(showContainer && 'text-primary')}
            disabled={!agentId}
            aria-pressed={showContainer}
            onClick={() => setShowContainer((v) => !v)}
            title={agentId ? `Browse ${agentId}'s live container filesystem` : 'Open an agent workspace to browse its container'}
          >
            <Icon icon={Boxes} className="mr-1" />
            Container FS
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className={cn(showTerminal && 'text-primary')}
            disabled={!agentId}
            aria-pressed={showTerminal}
            onClick={() => setShowTerminal((v) => !v)}
            title={agentId ? `Terminal in ${agentId}'s container` : 'Open an agent workspace to use a terminal'}
          >
            <Icon icon={TerminalSquare} className="mr-1" />
            In-container shell
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={returnToChat}>
            <Icon icon={X} />
          </Button>
        </div>
        <div className="min-h-0 flex-1">
          {showContainer && agentId ? (
            <ContainerBrowser key={agentId} agentId={agentId} />
          ) : (
            <WorkspaceView className="h-full" defaultTreeWidth={256} treeStorageKey="ws-ide" />
          )}
        </div>
        {showTerminal && agentId && (
          <div className="h-64 shrink-0 border-t border-border">
            <WorkspaceTerminal key={agentId} agentId={agentId} />
          </div>
        )}
      </div>
    </WorkspaceShell>
  )
}

export default WorkspaceIDE
