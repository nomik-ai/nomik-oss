// The path trail above a file. Each crumb navigates to that directory; the scope root crumb (the
// shared workspace or an agent id) resets to the top. Presentational — the host decides what
// "navigate" does (select dir in the tree, push a new file path, etc).
import { ChevronRight } from 'lucide-react'
import { cn, Icon } from '@nomik/ui'
import type { FsScope } from '@/shared/lib/fs-provider'

interface Props {
  scope: FsScope
  id: string | null
  path: string
  onNavigate: (dirPath: string) => void
  className?: string
}

export function Breadcrumbs({ scope, id, path, onNavigate, className }: Props) {
  const segments = path.split('/').filter(Boolean)
  const rootLabel = scope === 'agent' ? (id ?? 'agent') : 'shared'

  return (
    <nav className={cn('flex items-center gap-0.5 text-xs text-muted-foreground min-w-0', className)} aria-label="Breadcrumb">
      <button
        type="button"
        onClick={() => onNavigate('')}
        className="shrink-0 rounded px-1 py-0.5 font-medium text-foreground hover:bg-accent transition-colors"
      >
        {rootLabel}
      </button>
      {segments.map((seg, i) => {
        const to = segments.slice(0, i + 1).join('/')
        const last = i === segments.length - 1
        return (
          <span key={to} className="flex items-center gap-0.5 min-w-0">
            <Icon icon={ChevronRight} size="xs" className="shrink-0 opacity-50" />
            <button
              type="button"
              onClick={() => onNavigate(to)}
              className={cn(
                'truncate rounded px-1 py-0.5 hover:bg-accent transition-colors',
                last ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {seg}
            </button>
          </span>
        )
      })}
    </nav>
  )
}
