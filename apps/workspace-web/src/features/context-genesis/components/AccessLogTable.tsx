import { useQuery } from '@tanstack/react-query'
import { ScrollText, User, Bot } from 'lucide-react'
import { Badge, Card, CardContent, EmptyState, Icon, LoadingState, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { contextGenesisApi } from '../api/contextGenesisApi'
import type { AccessLogEntry } from '../lib/types'

// Context Manager (05c · CM7) — "trust, provenance & access log". The F5 projection access-log: every
// time an agent (or you) projected a context slice — when, who, how many contexts, at what depth. Reads
// the owner-gated audit log filtered to `context.project` (so it's owner-visible only; a member sees a
// quiet note). This is the "see who else saw" surface that makes awareness accountable, not invisible.
function relWhen(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(diff) || diff < 0) return ''
  const m = Math.floor(diff / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

function num(v: unknown): number | null { return typeof v === 'number' ? v : null }

export function AccessLogTable({ wsId }: { wsId: string }) {
  const q = useQuery({
    queryKey: ['ctx-genesis', 'access-log', wsId],
    queryFn: ({ signal }) => contextGenesisApi.accessLog(wsId, signal),
    enabled: !!wsId,
    retry: false, // a 403 (non-owner) is a permission fact, not a transient failure — don't hammer it
  })

  const status = (q.error as { response?: { status?: number } } | undefined)?.response?.status
  const principals = q.data?.principals ?? {}
  const entries = q.data?.entries ?? []

  const who = (e: AccessLogEntry): { label: string; isAgent: boolean } => {
    const isAgent = (e.ctx?.principalType as string | undefined) === 'agent'
    const named = e.principalId ? principals[e.principalId] : undefined
    return { label: named ?? (isAgent ? 'An agent' : e.principalId ? `${e.principalId.slice(0, 8)}…` : 'System'), isAgent }
  }

  return (
    <section aria-label="Access log — who projected which contexts">
      <h2 className="mb-3 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon icon={ScrollText} size="xs" className="mr-1.5 inline" /> Access log — who saw which contexts
      </h2>
      <Card>
        <CardContent className="p-0">
          {q.isLoading ? (
            <LoadingState block label="Loading access log…" className="py-8" />
          ) : status === 403 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">The context access log is visible to workspace owners.</p>
          ) : q.isError ? (
            <StateBanner tone="error" title="Couldn’t load the access log" body={extractApiErrorMessage(q.error)}
              action={{ label: 'Retry', onClick: () => { void q.refetch() } }} className="m-4" />
          ) : entries.length === 0 ? (
            <EmptyState variant="bare" icon={ScrollText} title="No access yet"
              description="When an agent projects one of your contexts, it’s logged here — when, who, and at what depth." className="py-8" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-label-xs uppercase tracking-wider text-muted-foreground">
                    <th className="px-4 py-2 font-normal">When</th>
                    <th className="px-4 py-2 font-normal">Who</th>
                    <th className="px-4 py-2 font-normal">Contexts</th>
                    <th className="px-4 py-2 font-normal">Depth</th>
                    <th className="px-4 py-2 font-normal tabular-nums">Saw</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {entries.map((e) => {
                    const w = who(e)
                    const ctxCount = Array.isArray(e.ctx?.contexts) ? (e.ctx.contexts as unknown[]).length : null
                    const depth = typeof e.ctx?.depth === 'string' ? (e.ctx.depth as string) : null
                    const counts = (e.ctx?.counts ?? {}) as Record<string, unknown>
                    const seen = num(counts.entities)
                    return (
                      <tr key={e.id} className="hover:bg-muted/30">
                        <td className="px-4 py-2.5 font-mono text-code-xs text-muted-foreground">{relWhen(e.createdAt)}</td>
                        <td className="px-4 py-2.5">
                          <span className="flex items-center gap-1.5">
                            <Icon icon={w.isAgent ? Bot : User} size="xs" className={w.isAgent ? 'text-signature' : 'text-muted-foreground'} />
                            <span className="font-medium">{w.label}</span>
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">{ctxCount != null ? `${ctxCount} context${ctxCount === 1 ? '' : 's'}` : '—'}</td>
                        <td className="px-4 py-2.5">{depth ? <Badge variant="outline" className="font-mono text-label-xs">{depth}</Badge> : <span className="text-muted-foreground">—</span>}</td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-muted-foreground">{seen != null ? `${seen} entities` : '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  )
}
