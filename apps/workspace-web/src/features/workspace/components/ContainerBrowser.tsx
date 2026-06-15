// Read-only browser for an agent's LIVE container rootfs (the v2 "beyond the host bind" view). Fully
// self-contained: it injects the containerExecProvider and keeps its OWN selection state, so it never
// pollutes the bind-FS tabs/drafts in the shared workspace store. Same FileTree + FileView primitives.
import { useState } from 'react'
import { FolderOpen, FileWarning } from 'lucide-react'
import { cn, Icon } from '@nomik/ui'
import { ErrorBoundary } from '@/shared/components/ErrorBoundary'
import { FsProviderContext } from '@/shared/lib/fs-provider'
import { containerExecProvider } from '../api/containerExecProvider'
import { FileTree } from './FileTree'
import { FileView } from './FileView'
import { FileNotice } from './FileNotice'

export function ContainerBrowser({ agentId, treeWidthClass = 'w-64' }: { agentId: string; treeWidthClass?: string }) {
  const [path, setPath] = useState<string | null>(null)

  return (
    <FsProviderContext.Provider value={containerExecProvider}>
      <div className="flex h-full min-h-0">
        <aside className={cn('shrink-0 overflow-hidden border-r border-border bg-sidebar/40', treeWidthClass)}>
          <FileTree
            key={agentId}
            scope="agent"
            id={agentId}
            selectedPath={path}
            hidden
            onSelect={({ path: p }) => setPath(p)}
          />
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-8 shrink-0 items-center gap-1 truncate border-b border-border px-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{agentId}</span>
            <span className="truncate">· /{path ?? ''} · container rootfs (read-only)</span>
          </div>
          <div className="min-h-0 flex-1">
            {path ? (
              <ErrorBoundary key={path} fallback={<FileNotice icon={FileWarning} title="Couldn't render this file" detail={path} />}>
                <FileView scope="agent" id={agentId} path={path} />
              </ErrorBoundary>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
                <Icon icon={FolderOpen} size="lg" />
                <p className="text-sm">Select a file in the container</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </FsProviderContext.Provider>
  )
}
