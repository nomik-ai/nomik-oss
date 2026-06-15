// A lazy, virtualized file tree over one scope. Each directory's children are fetched on first expand
// through the shared FileSystemProvider (via React Query's cache, so the tree and any open file share
// fetches), then flattened into a single list that @tanstack/react-virtual renders. Self-contained and
// embeddable: drop it anywhere inside an <FsProviderContext.Provider>.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronRight, ChevronDown, Loader2, Folder, FolderOpen, RefreshCw } from 'lucide-react'
import { cn, Spinner, Icon } from '@nomik/ui'
import { timeAgo } from '@/shared/lib/time'
import { useFormatters } from '@/shared/intl'
import { useFsProvider } from '@/shared/lib/fs-provider'
import type { FsScope, DirEntry } from '@/shared/lib/fs-provider'
import { fileIcon, formatBytes } from '../lib/fileMeta'

interface Props {
  scope: FsScope
  id: string | null
  selectedPath?: string | null
  // When set, auto-expand the tree down to this path and scroll it into view (e.g. the file a chat link
  // opened). Ancestor directories load on demand.
  revealPath?: string | null
  // When the reveal target is itself a directory (a folder link / breadcrumb), expand it too — not just
  // its ancestors — so its contents show.
  revealIsDir?: boolean
  onSelect: (target: { path: string; type: 'dir' | 'file' }) => void
  hidden?: boolean
  // Show per-row metadata (size for files + relative modified time). Full details are always in the row title.
  showMeta?: boolean
  density?: 'comfortable' | 'compact'
  className?: string
}

// Imperative handle (§3.6.8) — a host can reveal a path in the tree without a prop round-trip.
export interface FileTreeHandle {
  reveal(path: string): void
}

interface Row {
  entry: DirEntry
  path: string
  depth: number
}

export const FileTree = forwardRef<FileTreeHandle, Props>(function FileTree(
  { scope, id, selectedPath, revealPath, revealIsDir = false, onSelect, hidden = false, showMeta = false, density = 'comfortable', className },
  handleRef,
) {
  const fmt = useFormatters()
  const ROW_H = density === 'compact' ? 22 : 26
  const provider = useFsProvider()
  // Imperative reveal target (merged with the revealPath prop below).
  const [imperativeReveal, setImperativeReveal] = useState<string | null>(null)
  useImperativeHandle(handleRef, () => ({ reveal: (p: string) => setImperativeReveal(p) }), [])
  const qc = useQueryClient()
  const [nodes, setNodes] = useState<Map<string, DirEntry[]>>(new Map())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [errored, setErrored] = useState<Set<string>>(new Set())
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  // Refs so the live-watch subscription can reach the latest nodes/loadDir without resubscribing.
  const nodesRef = useRef(nodes)
  nodesRef.current = nodes

  const loadDir = useCallback(
    async (path: string) => {
      setLoading((s) => new Set(s).add(path))
      try {
        const res = await qc.fetchQuery({
          queryKey: ['fs', provider.id, 'list', scope, id, path, hidden],
          queryFn: () => provider.list(scope, id, path, { hidden }),
          staleTime: 5000,
          retry: 2, // ride out a brief backend reload (dev proxy 500s while :3104 restarts)
        })
        setNodes((m) => new Map(m).set(path, res.entries))
        setErrored((s) => { if (!s.has(path)) return s; const n = new Set(s); n.delete(path); return n })
      } catch {
        // Do NOT cache an empty listing on failure (that strands the folder looking empty). Mark it
        // errored and collapse it so the chevron flips back — re-expanding refetches.
        setErrored((s) => new Set(s).add(path))
        setExpanded((s) => { if (!s.has(path)) return s; const n = new Set(s); n.delete(path); return n })
      } finally {
        setLoading((s) => {
          const n = new Set(s)
          n.delete(path)
          return n
        })
      }
    },
    [provider, qc, scope, id, hidden],
  )
  const loadDirRef = useRef(loadDir)
  loadDirRef.current = loadDir

  // Live updates: reload any loaded directory whose contents changed (an agent created/removed a file).
  // Structural events only ('change' is file content — handled by the open file's own refetch). Reloads
  // are coalesced over 200ms so a burst (e.g. an agent writing many files) is one refresh per dir.
  const pendingRef = useRef<Set<string>>(new Set())
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduleReload = useCallback(
    (dir: string) => {
      pendingRef.current.add(dir)
      if (flushTimerRef.current) return
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null
        const dirs = [...pendingRef.current]
        pendingRef.current.clear()
        for (const d of dirs) {
          if (!nodesRef.current.has(d)) continue // only refresh dirs we're actually showing
          qc.invalidateQueries({ queryKey: ['fs', provider.id, 'list', scope, id, d] })
          loadDirRef.current(d)
        }
      }, 200)
    },
    [qc, provider.id, scope, id],
  )

  useEffect(() => {
    if (!provider.watch) return
    const unsub = provider.watch((e) => {
      if (e.scope !== scope || e.id !== id || e.type === 'change') return
      const dir = e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : ''
      scheduleReload(dir)
    })
    return () => {
      unsub()
      if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null }
    }
  }, [provider, scope, id, scheduleReload])

  // Reset and reload the root whenever the scope/agent/hidden flag changes.
  useEffect(() => {
    setNodes(new Map())
    setExpanded(new Set())
    setErrored(new Set())
    loadDir('')
  }, [scope, id, hidden, loadDir])

  const toggle = useCallback(
    (path: string) => {
      setExpanded((s) => {
        const n = new Set(s)
        if (n.has(path)) n.delete(path)
        else {
          n.add(path)
          if (!nodes.has(path)) loadDir(path)
        }
        return n
      })
    },
    [nodes, loadDir],
  )

  // The reveal target is either the prop or an imperative reveal() call.
  const effectiveReveal = revealPath ?? imperativeReveal

  // Reveal: expand (and load) every ancestor directory of the target so it becomes visible.
  // Ancestors can be listed directly, so they load in parallel — no need to wait on the parent chain.
  useEffect(() => {
    if (!effectiveReveal) return
    const parts = effectiveReveal.split('/').filter(Boolean)
    // For a file, expand its ancestor dirs; for a directory target, expand it too so its contents show.
    const toExpand = (revealIsDir ? parts : parts.slice(0, -1)).map((_, i) => parts.slice(0, i + 1).join('/'))
    if (toExpand.length === 0) return
    setExpanded((s) => {
      const n = new Set(s)
      toExpand.forEach((a) => n.add(a))
      return n
    })
    // Read nodes/loadDir LIVE via refs (declared above for the live-watch
    // subscription — reuse here). Listing them in deps would re-fire this
    // effect every time loadDir resolves a directory, causing infinite walk.
    toExpand.forEach((a) => { if (!nodesRef.current.has(a)) loadDirRef.current(a) })
  }, [effectiveReveal, revealIsDir, scope, id])

  // Flatten the loaded+expanded tree into the virtualizer's row list.
  const rows = useMemo(() => {
    const out: Row[] = []
    const walk = (dirPath: string, depth: number) => {
      const entries = nodes.get(dirPath)
      if (!entries) return
      for (const entry of entries) {
        const path = dirPath ? `${dirPath}/${entry.name}` : entry.name
        out.push({ entry, path, depth })
        if (entry.type === 'dir' && expanded.has(path)) walk(path, depth + 1)
      }
    }
    walk('', 0)
    return out
  }, [nodes, expanded])

  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => ROW_H,
    overscan: 12,
    getItemKey: (i) => rows[i].path,
  })

  // Once the revealed file's row exists (its ancestors finished loading), scroll it into view.
  useEffect(() => {
    if (!effectiveReveal) return
    const idx = rows.findIndex((r) => r.path === effectiveReveal)
    if (idx >= 0) virt.scrollToIndex(idx, { align: 'center' })
  }, [rows, effectiveReveal, virt])

  const rootLoading = loading.has('') && !nodes.has('')
  const rootError = errored.has('') && !nodes.has('')

  return (
    <div ref={scrollerRef} className={cn('h-full overflow-auto py-1 text-sm select-none', className)}>
      {rootLoading ? (
        <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          <Spinner size="sm" /> Loading…
        </div>
      ) : rootError ? (
        <div className="px-3 py-2 text-xs text-muted-foreground">
          <p className="mb-1.5">Couldn’t load workspace.</p>
          <button
            type="button"
            onClick={() => loadDir('')}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-foreground hover:bg-accent"
          >
            <Icon icon={RefreshCw} size="xs" /> Retry
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="px-3 py-2 text-xs text-muted-foreground">Empty</div>
      ) : (
        <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
          {virt.getVirtualItems().map((vi) => {
            const { entry, path, depth } = rows[vi.index]
            const isDir = entry.type === 'dir'
            const isOpen = expanded.has(path)
            const isSel = selectedPath === path
            const isLoading = isDir && loading.has(path)
            const Chevron = isOpen ? ChevronDown : ChevronRight
            const FolderIcon = isOpen ? FolderOpen : Folder
            const FileTypeIcon = fileIcon(entry.name)
            return (
              <button
                type="button"
                key={vi.key}
                onClick={() => (isDir ? toggle(path) : onSelect({ path, type: 'file' }))}
                title={`${entry.name} · ${isDir ? 'folder' : formatBytes(entry.size)} · modified ${fmt.instant(entry.mtime)}`}
                className={cn(
                  'absolute left-0 top-0 flex w-full items-center gap-1 rounded-sm px-1 text-left transition-colors',
                  isSel ? 'bg-sidebar-accent text-sidebar-accent-foreground' : 'hover:bg-accent text-foreground',
                )}
                style={{
                  height: ROW_H,
                  transform: `translateY(${vi.start}px)`,
                  paddingLeft: 8 + depth * 12,
                }}
              >
                {isDir ? (
                  isLoading ? (
                    <Icon icon={Loader2} size="xs" spin className="shrink-0 text-muted-foreground" />
                  ) : (
                    <Icon icon={Chevron} size="xs" className="shrink-0 text-muted-foreground" />
                  )
                ) : (
                  <span className="w-3.5 shrink-0" />
                )}
                {isDir ? (
                  <Icon icon={FolderIcon} size="xs" className="shrink-0 text-muted-foreground" />
                ) : (
                  <Icon icon={FileTypeIcon} size="xs" className="shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {showMeta && (
                  <span className="shrink-0 pl-2 text-label-xs tabular-nums text-muted-foreground">
                    {isDir ? timeAgo(entry.mtime, fmt.ctx) : `${formatBytes(entry.size)} · ${timeAgo(entry.mtime, fmt.ctx)}`}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})
