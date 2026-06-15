// The slide-in Workspace panel — a right-side drawer that opens wherever a workspace file link is
// clicked (chat, thread). Peeks the file beside the conversation; "maximize" escalates to the full IDE
// route. Mounted globally and gated on the store's `open` flag.
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { X, Maximize2, FolderTree } from 'lucide-react'
import { Button, Icon } from '@nomik/ui'
import { buildWsLink } from '@/shared/lib/workspacePath'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { useWorkspacePanelStore } from '../stores/workspacePanelStore'
import { useResizableWidth } from '@/shared/hooks/useResizableWidth'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { WorkspaceView } from './WorkspaceView'

export function WorkspacePanel() {
  const open = useWorkspacePanelStore((s) => s.open)
  const close = useWorkspacePanelStore((s) => s.close)
  const tabs = useWorkspacePanelStore((s) => s.tabs)
  const activeKey = useWorkspacePanelStore((s) => s.activeKey)
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const panel = useResizableWidth(672, { min: 360, max: 1400, edge: 'left', storageKey: STORAGE_KEYS.workspacePanelWidth })

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, close])

  if (!open) return null

  const active = tabs.find((t) => t.key === activeKey) ?? null
  const maximize = () => {
    const q = active ? `?ws=${encodeURIComponent(buildWsLink(active))}` : ''
    navigate(`${ws('files')}${q}`)
    close()
  }

  return (
    <aside
      className="fixed inset-y-0 right-0 z-modal flex flex-col border-l border-border bg-background shadow-2xl"
      style={{ width: panel.width, maxWidth: '95vw' }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workspace panel"
        onPointerDown={panel.onPointerDown}
        onPointerMove={panel.onPointerMove}
        onPointerUp={panel.onPointerUp}
        className="absolute inset-y-0 left-0 z-sticky -ml-0.5 w-1.5 cursor-col-resize transition-colors hover:bg-primary/50"
      />
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <Icon icon={FolderTree} className="text-primary" />
        <div className="flex-1 text-sm font-semibold">Workspace</div>
        <Button variant="ghost" size="icon-sm" aria-label="Open full IDE" onClick={maximize}>
          <Icon icon={Maximize2} />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="Close workspace" onClick={close}>
          <Icon icon={X} />
        </Button>
      </header>
      <WorkspaceView className="flex-1" defaultTreeWidth={176} treeStorageKey="ws-panel" />
    </aside>
  )
}
