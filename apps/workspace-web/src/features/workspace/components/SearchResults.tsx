// Search hits for the current scope, shown in place of the tree while a query is active. Each hit opens
// the file on click. Lean flat list (path · line · snippet) — grouping/line-jump can come later.

import { cn, Spinner } from '@nomik/ui'
import type { FsScope } from '@/shared/lib/fs-provider'
import { useSearch } from '../hooks/useSearch'
import { fileIcon } from '../lib/fileMeta'

interface Props {
  scope: FsScope
  id: string | null
  query: string
  onOpen: (path: string, line: number) => void
}

export function SearchResults({ scope, id, query, onOpen }: Props) {
  const { data, isFetching, isError } = useSearch(scope, id, query)

  if (isFetching && !data) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
        <Spinner size="sm" /> Searching…
      </div>
    )
  }
  if (isError) return <div className="px-3 py-2 text-xs text-destructive">Search failed</div>
  if (!data || data.length === 0) return <div className="px-3 py-2 text-xs text-muted-foreground">No matches</div>

  return (
    <div className="h-full overflow-auto py-1 text-sm">
      <div className="px-3 pb-1 text-code-xs uppercase tracking-wide text-muted-foreground">{data.length} matches</div>
      {data.map((hit, i) => {
        const IconCmp = fileIcon(hit.path)
        const name = hit.path.split('/').pop() || hit.path
        return (
          <button
            type="button"
            key={`${hit.path}:${hit.line}:${i}`}
            onClick={() => onOpen(hit.path, hit.line)}
            className="flex w-full flex-col items-start gap-0.5 rounded-sm px-2 py-1 text-left hover:bg-accent"
            title={`${hit.path}:${hit.line}`}
          >
            <span className="flex w-full items-center gap-1.5 text-foreground">
              <IconCmp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{name}</span>
              <span className="ml-auto shrink-0 text-code-xs text-muted-foreground">:{hit.line}</span>
            </span>
            <span className={cn('w-full truncate pl-5 font-mono text-code-xs text-muted-foreground')}>{hit.text.trim()}</span>
            <span className="truncate pl-5 text-label-xs text-muted-foreground/70">{hit.path}</span>
          </button>
        )
      })}
    </div>
  )
}
