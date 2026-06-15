// The reusable IDE body: open-file tabs, a collapsible explorer, breadcrumbs, and the file view — all
// driven by the shared workspacePanelStore. Both the slide-in panel and the full-page IDE wrap this
// with their own chrome, so the two stay in sync (same open files, same active tab).
import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { PanelLeft, FolderOpen, Search, X, Eye, EyeOff, Info } from 'lucide-react'
import { cn, SimpleSelect, Input, Icon } from '@nomik/ui'
import { timeAgo } from '@/shared/lib/time'
import { Button } from '@nomik/ui'
import { ErrorBoundary } from '@/shared/components/ErrorBoundary'
import { useFsProvider } from '@/shared/lib/fs-provider'
import { useWorkspacePanelStore } from '../stores/workspacePanelStore'
import { useAgents } from '../hooks/useAgents'
import { useResizableWidth } from '@/shared/hooks/useResizableWidth'
import { useConfirm } from '@/shared/hooks/useConfirm'
import { useFile } from '../hooks/useFile'
import { formatBytes, isImage } from '../lib/fileMeta'
import { FileTabs } from './FileTabs'
import { FileTree } from './FileTree'
import { FileView } from './FileView'
import { FileNotice } from './FileNotice'
import { SearchResults } from './SearchResults'
import { Breadcrumbs } from './Breadcrumbs'
import { FileWarning } from 'lucide-react'

interface Props {
  className?: string
  defaultTreeWidth?: number
  treeStorageKey?: string
}

export function WorkspaceView({ className, defaultTreeWidth = 208, treeStorageKey }: Props) {
  const tree = useResizableWidth(defaultTreeWidth, {
    min: 140,
    max: 480,
    edge: 'right',
    storageKey: treeStorageKey ? `${treeStorageKey}-tree` : undefined,
  })
  const provider = useFsProvider()
  const canWrite = !!provider.capabilities.write
  const tabs = useWorkspacePanelStore((s) => s.tabs)
  const activeKey = useWorkspacePanelStore((s) => s.activeKey)
  const root = useWorkspacePanelStore((s) => s.root)
  const drafts = useWorkspacePanelStore((s) => s.drafts)
  const setActive = useWorkspacePanelStore((s) => s.setActive)
  const closeTab = useWorkspacePanelStore((s) => s.closeTab)
  const openFile = useWorkspacePanelStore((s) => s.openFile)
  const openFileAtLine = useWorkspacePanelStore((s) => s.openFileAtLine)
  const openWorkspace = useWorkspacePanelStore((s) => s.openWorkspace)
  const agentLabels = useWorkspacePanelStore((s) => s.agentLabels)
  const pendingReveal = useWorkspacePanelStore((s) => s.pendingReveal)
  const { data: agents } = useAgents()
  const confirm = useConfirm()

  // A tab is dirty iff it has an unsaved draft (drafts is the single source of truth).
  const tabsWithDirty = tabs.map((t) => ({ ...t, dirty: t.key in drafts }))

  // Confirm before discarding unsaved edits when a dirty tab is closed.
  const handleClose = async (key: string) => {
    if (key in drafts && !(await confirm({ title: 'Discard unsaved changes?', body: 'Your unsaved edits to this file will be lost.', tone: 'destructive', confirmLabel: 'Discard' }))) return
    closeTab(key)
  }

  const [showTree, setShowTree] = useState(true)
  const [revealOverride, setRevealOverride] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(true) // hidden files (.memory, dotfiles) visible by default
  const [showMeta, setShowMeta] = useState(true) // per-row size + modified time, on by default

  // Search: `query` is the live input; `debounced` is what actually hits the backend.
  const canSearch = !!provider.capabilities.search
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 250)
    return () => clearTimeout(t)
  }, [query])
  const searching = debounced.trim().length >= 2

  const active = tabs.find((t) => t.key === activeKey) ?? null
  // Open file's metadata for the header (size · modified). Reads FileView's cached blob (same query key —
  // no extra fetch); skips images, whose blob FileView never fetches (they render via rawUrl).
  const activeBlob = useFile(active?.scope ?? 'shared', active?.id ?? null, active?.path ?? null, { enabled: !!active && !isImage(active?.path ?? '') })
  const activeMeta = activeBlob.data ? `${formatBytes(activeBlob.data.size)} · modified ${timeAgo(activeBlob.data.mtime)}` : null
  // Explorer is rooted at `root` (which the open file or "open agent workspace" sets). The active file is
  // only highlighted/revealed in the tree when it actually lives under the current root.
  const treeScope = root.scope
  const treeId = root.id
  const activeInRoot = !!active && active.scope === treeScope && active.id === treeId

  // A newly focused file (or re-root) resets the reveal target so the explorer re-reveals the open file,
  // not a dir a breadcrumb previously jumped to.
  useEffect(() => {
    setRevealOverride(null)
    setQuery('') // a new root starts a fresh search context
  }, [activeKey, treeScope, treeId])

  // Reveal target: a breadcrumb folder, else a clicked folder link (pendingReveal), else the open file.
  const revealFromPending = pendingReveal && pendingReveal.scope === treeScope && pendingReveal.id === treeId ? pendingReveal.path : null
  const revealPath = revealOverride ?? revealFromPending ?? (activeInRoot ? active!.path : null)
  // Folders expand themselves on reveal (breadcrumb / clicked dir); a file reveal expands ancestors only.
  const revealIsDir = revealPath != null && (revealOverride != null || revealPath === revealFromPending)
  // Show hidden entries when the user toggled it, or when revealing into a dotfile/dir (e.g. .memory).
  const needHidden = showHidden || (!!revealPath && revealPath.split('/').some((s) => s.startsWith('.')))

  // Live-refresh the OPEN file when it changes on disk — but never while it has unsaved edits (that's the
  // save-time conflict flow's job; clobbering a draft here would lose work). Refs so we subscribe once.
  const qc = useQueryClient()
  const activeRef = useRef(active)
  activeRef.current = active
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  useEffect(() => {
    if (!provider.watch) return
    return provider.watch((e) => {
      const a = activeRef.current
      if (!a || e.scope !== a.scope || e.id !== a.id || e.path !== a.path) return
      if (e.type !== 'change' && e.type !== 'add') return
      if (a.key in draftsRef.current) return // unsaved edits present — leave it alone
      qc.invalidateQueries({ queryKey: ['fs', provider.id, 'read', a.scope, a.id, a.path] })
    })
  }, [provider, qc])

  return (
    <div className={cn('flex h-full flex-col min-h-0', className)}>
      <FileTabs tabs={tabsWithDirty} activeKey={activeKey} onSelect={setActive} onClose={handleClose} />
      <div className="flex flex-1 min-h-0">
        {showTree && (
          <aside className="flex shrink-0 flex-col overflow-hidden bg-sidebar/40" style={{ width: tree.width }}>
            {agents && agents.length > 0 && (
              <div className="shrink-0 px-1.5 pt-1.5">
                <SimpleSelect
                  aria-label="Workspace scope"
                  className="h-7 px-2 text-xs"
                  value={treeScope === 'agent' ? `agent:${treeId}` : 'shared'}
                  onValueChange={(v) => {
                    if (v === 'shared') openWorkspace({ scope: 'shared', id: null })
                    else openWorkspace({ scope: 'agent', id: v.slice('agent:'.length) })
                  }}
                  options={[
                    { value: 'shared', label: 'shared workspace' },
                    ...agents.map((a) => ({ value: `agent:${a}`, label: agentLabels[a] || a })),
                  ]}
                />
              </div>
            )}
            {canSearch && (
              <div className="relative shrink-0 p-1.5">
                <Input
                  size="sm"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search files…"
                  aria-label="Search files"
                  startIcon={<Icon icon={Search} size="sm" />}
                  className="text-xs"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setQuery('')}
                    className="absolute right-4 top-1/2 grid h-4 w-4 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-accent"
                  >
                    <Icon icon={X} size="xs" />
                  </button>
                )}
              </div>
            )}
            <div className="min-h-0 flex-1">
              {searching ? (
                <SearchResults
                  scope={treeScope}
                  id={treeId}
                  query={debounced}
                  onOpen={(path, line) => openFileAtLine({ scope: treeScope, id: treeId, path }, line)}
                />
              ) : (
                <FileTree
                  scope={treeScope}
                  id={treeId}
                  selectedPath={activeInRoot ? active!.path : null}
                  revealPath={revealPath}
                  revealIsDir={revealIsDir}
                  hidden={needHidden}
                  showMeta={showMeta}
                  onSelect={({ path }) => openFile({ scope: treeScope, id: treeId, path })}
                />
              )}
            </div>
          </aside>
        )}
        {showTree && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize explorer"
            onPointerDown={tree.onPointerDown}
            onPointerMove={tree.onPointerMove}
            onPointerUp={tree.onPointerUp}
            className="w-1.5 shrink-0 cursor-col-resize bg-border transition-colors hover:bg-primary/50"
          />
        )}
        <div className="flex flex-1 flex-col min-w-0">
          <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border px-1.5">
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0"
              aria-label={showTree ? 'Hide explorer' : 'Show explorer'}
              aria-pressed={showTree}
              onClick={() => setShowTree((v) => !v)}
            >
              <Icon icon={PanelLeft} size="sm" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-6 w-6 shrink-0', showHidden && 'text-primary')}
              aria-label={showHidden ? 'Hide hidden files' : 'Show hidden files'}
              aria-pressed={showHidden}
              title={showHidden ? 'Hide dotfiles' : 'Show hidden files (.memory, dotfiles)'}
              onClick={() => setShowHidden((v) => !v)}
            >
              {showHidden ? <Icon icon={Eye} size="sm" /> : <Icon icon={EyeOff} size="sm" />}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-6 w-6 shrink-0', showMeta && 'text-primary')}
              aria-label={showMeta ? 'Hide file details' : 'Show file details'}
              aria-pressed={showMeta}
              title={showMeta ? 'Hide size & modified time' : 'Show size & modified time'}
              onClick={() => setShowMeta((v) => !v)}
            >
              <Icon icon={Info} size="sm" />
            </Button>
            {active ? (
              <Breadcrumbs scope={active.scope} id={active.id} path={active.path} onNavigate={setRevealOverride} />
            ) : (
              <span className="truncate text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{treeScope === 'agent' ? treeId : 'shared'}</span> · select a file
              </span>
            )}
            {showMeta && activeMeta && (
              <span className="ml-auto shrink-0 pl-2 text-code-xs tabular-nums text-muted-foreground">{activeMeta}</span>
            )}
          </div>
          <div className="flex-1 min-h-0">
            {active ? (
              <ErrorBoundary
                key={active.key}
                fallback={<FileNotice icon={FileWarning} title="Couldn't render this file" detail={active.path} />}
              >
                <FileView scope={active.scope} id={active.id} path={active.path} tabKey={active.key} editable={canWrite} />
              </ErrorBoundary>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
                <Icon icon={FolderOpen} size="lg" />
                <p className="text-sm">Select a file to view</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
