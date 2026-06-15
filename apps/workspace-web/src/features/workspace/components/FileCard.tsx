// The inline representation of a workspace file inside chat/markdown. Collapsed it's an inline chip (flows
// in a sentence); expanded it becomes a block with a capped, read-only FileView right there in the thread
// (lazy — no editor mounts until expanded). A second affordance opens it in the docked workspace panel.
import { useState } from 'react'
import { ChevronRight, ChevronDown, PanelRight, Folder } from 'lucide-react'
import { cn, Icon } from '@nomik/ui'
import { ErrorBoundary } from '@/shared/components/ErrorBoundary'
import { looksLikeDir, type WsTarget } from '@/shared/lib/workspacePath'
import { fileIcon } from '../lib/fileMeta'
import { FileView } from './FileView'

interface Props {
  target: WsTarget
  onOpen: (target: WsTarget) => void
  label?: string
  defaultExpanded?: boolean
  className?: string
}

export function FileCard({ target, onOpen, label, defaultExpanded = false, className }: Props) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const name = label || target.path.split('/').pop() || target.path
  const title = target.scope === 'agent' ? `${target.id}: ${target.path}` : target.path

  // A directory link can't be previewed inline (it isn't a file) — render a folder chip that opens the
  // explorer there instead, so clicking it never tries to read a folder as a file.
  if (looksLikeDir(target.path)) {
    return (
      <button
        type="button"
        onClick={() => onOpen(target)}
        title={`Open ${title} in the workspace`}
        className={cn('inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 align-middle text-xs font-medium text-card-foreground hover:bg-accent', className)}
      >
        <Icon icon={Folder} size="xs" className="shrink-0 text-muted-foreground" />
        <span className="max-w-[16rem] truncate">{name}</span>
      </button>
    )
  }

  const IconCmp = fileIcon(name)

  // Inline chip when collapsed (valid in a sentence); a block when expanded (so the FileView nests legally).
  const Wrapper = expanded ? 'div' : 'span'

  return (
    <Wrapper className={cn(expanded ? 'my-1 block max-w-2xl' : 'inline-flex align-middle', className)}>
      <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-xs">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1 font-medium text-card-foreground hover:underline"
          title={title}
          aria-expanded={expanded}
        >
          {expanded ? <Icon icon={ChevronDown} size="xs" className="shrink-0" /> : <Icon icon={ChevronRight} size="xs" className="shrink-0" />}
          <Icon icon={IconCmp} size="xs" className="shrink-0 text-muted-foreground" />
          <span className="max-w-[16rem] truncate">{name}</span>
        </button>
        <button
          type="button"
          onClick={() => onOpen(target)}
          className="grid h-4 w-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent"
          aria-label="Open in workspace panel"
          title="Open in workspace panel"
        >
          <Icon icon={PanelRight} size="xs" />
        </button>
      </span>
      {expanded && (
        <div className="mt-1 overflow-hidden rounded-md border border-border">
          {/* Self-contained: a render error here shows a fallback, never crashes the chat message (§3.6.5). */}
          <ErrorBoundary fallback={<div className="p-3 text-xs text-muted-foreground">Couldn’t preview this file.</div>}>
            <FileView scope={target.scope} id={target.id} path={target.path} mode="inline" />
          </ErrorBoundary>
        </div>
      )}
    </Wrapper>
  )
}
