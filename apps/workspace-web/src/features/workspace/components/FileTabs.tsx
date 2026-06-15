// The open-file tab strip for the full IDE. Presentational: the host owns the open-tabs list and
// active selection; this renders them, badges unsaved tabs with a dot, and exposes select/close.
import { X } from 'lucide-react'
import { cn, Dot } from '@nomik/ui'
import type { FsScope } from '@/shared/lib/fs-provider'
import { fileIcon } from '../lib/fileMeta'

export interface FileTab {
  key: string
  scope: FsScope
  id: string | null
  path: string
  dirty?: boolean
}

interface Props {
  tabs: FileTab[]
  activeKey: string | null
  onSelect: (key: string) => void
  onClose: (key: string) => void
  className?: string
}

export function FileTabs({ tabs, activeKey, onSelect, onClose, className }: Props) {
  if (tabs.length === 0) return null
  return (
    <div className={cn('flex items-stretch overflow-x-auto border-b border-border bg-background', className)}>
      {tabs.map((tab) => {
        const name = tab.path.split('/').pop() || tab.path
        const IconCmp = fileIcon(name)
        const active = tab.key === activeKey
        return (
          <div
            key={tab.key}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            onClick={() => onSelect(tab.key)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(tab.key) } }}
            title={tab.scope === 'agent' ? `${tab.id}: ${tab.path}` : tab.path}
            className={cn(
              'group flex shrink-0 cursor-pointer items-center gap-1.5 border-r border-border px-3 py-1.5 text-xs transition-colors',
              active ? 'bg-signature-tint text-signature font-bold' : 'text-muted-foreground hover:bg-accent',
            )}
          >
            <IconCmp className="h-3.5 w-3.5 shrink-0" />
            <span className="max-w-[12rem] truncate">{name}</span>
            <button
              type="button"
              aria-label={`Close ${name}`}
              onClick={(e) => { e.stopPropagation(); onClose(tab.key) }}
              className="ml-0.5 grid h-4 w-4 place-items-center rounded hover:bg-muted"
            >
              {tab.dirty ? (
                <Dot size="md" className="bg-foreground group-hover:hidden" />
              ) : null}
              <X className={cn('h-3 w-3', tab.dirty && 'hidden group-hover:block')} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
