import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ShieldCheck, Building2, Bot, GitBranch, Ban, type LucideIcon } from 'lucide-react'
import { Badge, Button, Card, CardContent, EmptyState, Icon, LoadingState, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useAgentLabel } from '@/features/knowledge/hooks/useAgentLabel'
import { contextGenesisApi } from '../api/contextGenesisApi'
import { useFormatters } from '@/shared/intl'
import type { ContextGrantRow, ContextRow, GrantScopeKind } from '../lib/types'

// Context Manager (05c · CM5) — "awareness per workspace / agent". The live ContextGrant ledger: each
// row is one grant — WHO (workspace · agent · sub-agent) can be aware of / act within WHICH contexts, at
// what depth / sensitivity ceiling and action coupling. The dials shown are exactly what the projection
// enforces (the table can't disagree with the gate), and revoke is instant (§10.4-b quarantines).
const SCOPE_ICON: Record<GrantScopeKind, LucideIcon> = { workspace: Building2, agent: Bot, 'sub-agent': GitBranch }
const ACTION_VARIANT: Record<string, 'outline' | 'secondary' | 'warning'> = { 'read-only': 'outline', draft: 'secondary', act: 'warning' }

export function AwarenessTable({ wsId, contexts }: { wsId: string; contexts: ContextRow[] }) {
  const fmt = useFormatters()
  const qc = useQueryClient()
  const resolveAgentLabel = useAgentLabel()
  const labelOf = useMemo(() => new Map(contexts.map((c) => [c.id, c.label])), [contexts])

  const q = useQuery({
    queryKey: ['ctx-genesis', 'grants', wsId],
    queryFn: ({ signal }) => contextGenesisApi.listGrants(wsId, signal),
    enabled: !!wsId,
  })
  const revoke = useMutation({
    mutationFn: (grantId: string) => contextGenesisApi.revokeGrant(wsId, grantId),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['ctx-genesis', 'grants', wsId] }); toast.success('Grant revoked — awareness stops now') },
    onError: (e) => toast.error('Could not revoke', { description: extractApiErrorMessage(e) }),
  })

  const scopeLabel = (g: ContextGrantRow): string => {
    if (g.toScope.kind === 'workspace') return 'Whole workspace'
    if (g.toScope.kind === 'agent') return resolveAgentLabel(g.toScope.id) ?? `Agent ${g.toScope.id.slice(0, 6)}`
    return `Sub-agent ${g.toScope.id.slice(0, 6)}`
  }
  const contextSummary = (ids: string[]): string => {
    const labels = ids.map((id) => labelOf.get(id) ?? `${id.slice(0, 6)}…`)
    if (labels.length <= 2) return labels.join(', ') || '—'
    return `${labels.slice(0, 2).join(', ')} +${labels.length - 2}`
  }

  return (
    <section aria-label="Awareness — who can see which worlds">
      <h2 className="mb-3 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon icon={ShieldCheck} size="xs" className="mr-1.5 inline" /> Awareness — who can see which worlds
      </h2>
      <Card>
        <CardContent className="p-0">
          {q.isLoading ? (
            <LoadingState block label="Loading grants…" className="py-8" />
          ) : q.isError ? (
            <StateBanner tone="error" title="Couldn’t load grants" body={extractApiErrorMessage(q.error)}
              action={{ label: 'Retry', onClick: () => { void q.refetch() } }} className="m-4" />
          ) : (q.data ?? []).length === 0 ? (
            <EmptyState variant="bare" icon={ShieldCheck} title="No grants yet"
              description="No agent has been granted awareness of a context. Your worlds stay private until you grant a scope." className="py-8" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-label-xs uppercase tracking-wider text-muted-foreground">
                    <th className="px-4 py-2 font-normal">Scope</th>
                    <th className="px-4 py-2 font-normal">Contexts</th>
                    <th className="px-4 py-2 font-normal">Depth</th>
                    <th className="px-4 py-2 font-normal">Sensitivity</th>
                    <th className="px-4 py-2 font-normal">Action</th>
                    <th className="px-4 py-2 font-normal">Expires</th>
                    <th className="px-4 py-2 font-normal" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {(q.data ?? []).map((g) => {
                    const ScopeGlyph = SCOPE_ICON[g.toScope.kind] ?? Bot
                    return (
                      <tr key={g.id} className={g.revoked ? 'opacity-50' : 'hover:bg-muted/30'}>
                        <td className="px-4 py-2.5">
                          <span className="flex items-center gap-1.5">
                            <Icon icon={ScopeGlyph} size="xs" className="text-muted-foreground" />
                            <span className="font-medium">{scopeLabel(g)}</span>
                            {g.revoked && <Badge variant="outline" className="text-label-xs">revoked</Badge>}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground" title={g.contexts.map((id) => labelOf.get(id) ?? id).join(', ')}>{contextSummary(g.contexts)}</td>
                        <td className="px-4 py-2.5"><Badge variant="outline" className="font-mono text-label-xs">{g.depthCeiling}</Badge></td>
                        <td className="px-4 py-2.5"><Badge variant="outline" className="font-mono text-label-xs">{g.sensitivityCeiling}</Badge></td>
                        <td className="px-4 py-2.5"><Badge variant={ACTION_VARIANT[g.actionCoupling] ?? 'outline'} className="font-mono text-label-xs">{g.actionCoupling}</Badge></td>
                        <td className="px-4 py-2.5 font-mono text-code-xs text-muted-foreground">{g.expiresAt ? fmt.instant(g.expiresAt, { dateStyle: 'medium' }) : 'never'}</td>
                        <td className="px-4 py-2.5 text-right">
                          {!g.revoked && (
                            <Button size="xs" variant="ghost" onClick={() => revoke.mutate(g.id)} disabled={revoke.isPending}
                              aria-label={`Revoke ${scopeLabel(g)}'s awareness`}>
                              <Icon icon={Ban} size="xs" className="mr-1" /> Revoke
                            </Button>
                          )}
                        </td>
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
