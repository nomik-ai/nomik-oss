// Context Manager (05c CM3) — "own and shape your worlds". The steady-state peer of
// the genesis sweep: the owner's context partition as a card grid, grouped into the two
// worlds, each card showing kind · status · sensitivity with the core verbs wired —
// Keep (confirm a proposed context) and Merge into… (collapse within a world). Reads the
// same listContexts query the genesis confirm phase uses (shared cache). Mounts under
// Manage (ManageLayout's focused chrome: section sub-nav, full-bleed, no channel rail).
// Below the partition: CM4 living-feed (born/decays from the live partition), CM5 awareness
// table (the live ContextGrant ledger + revoke) and CM7 access-log (F5, the audit read).
import { useState } from 'react'
import { useParams, Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Boxes, Lock, Home, Briefcase, Users, Handshake, Building2, Check, GitMerge, ArrowRight, FileText, type LucideIcon } from 'lucide-react'
import {
  Badge, Button, Card, CardContent, EmptyState, Icon, PageHeader, Skeleton, StateBanner, cn,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { contextGenesisApi } from '../api/contextGenesisApi'
import { groupContextsByWorld, mergeCandidatesFor, worldOfKind, KIND_LABEL } from '../lib/contextManagerView'
import { contextsToTicks } from '../lib/livingFeed'
import { LivingContextFeed } from '../components/LivingContextFeed'
import { ComprehendedThreads } from '../components/ComprehendedThreads'
import { ProvidersPanel } from '../components/ProvidersPanel'
import { DossierDialog } from '../components/DossierDialog'
import { AwarenessTable } from '../components/AwarenessTable'
import { AccessLogTable } from '../components/AccessLogTable'
import type { ContextRow, ContextStatus, World } from '../lib/types'

// Keyed by string, not ContextKind: the backend domain enum (context/domain/types.ts:
// personal · household · venture · engagement · role) has DRIFTED from the FE
// ContextKind type (work/team/client/org aren't real; engagement/role are missing).
// Map the real kinds + the legacy FE ones; the `?? Boxes` fallback covers any drift.
const KIND_ICON: Record<string, LucideIcon> = {
  personal: Lock, household: Home, venture: Briefcase, engagement: Handshake, role: Briefcase,
  work: Briefcase, team: Users, client: Handshake, org: Building2,
}
// World accent (border-top + name) — personal=brand, professional=signature. T5 tokens, no hex.
const WORLD_ACCENT: Record<World, { border: string; text: string }> = {
  personal: { border: 'border-t-primary', text: 'text-primary' },
  professional: { border: 'border-t-signature', text: 'text-signature' },
}
const STATUS_BADGE: Record<ContextStatus, { label: string; variant: 'warning' | 'success' | 'outline' }> = {
  proposed: { label: 'proposed', variant: 'warning' },
  active: { label: 'active', variant: 'success' },
  archived: { label: 'dormant', variant: 'outline' },
}

export function ContextManagerPage() {
  const { wsId = '' } = useParams()
  const qc = useQueryClient()
  const ctxQuery = useQuery({
    queryKey: ['ctx-genesis', 'contexts', wsId],
    queryFn: ({ signal }) => contextGenesisApi.listContexts(wsId, signal),
    enabled: !!wsId,
  })
  const rows = ctxQuery.data ?? []
  const groups = groupContextsByWorld(rows)
  const invalidate = () => qc.invalidateQueries({ queryKey: ['ctx-genesis', 'contexts', wsId] })

  const confirm = useMutation({
    mutationFn: (id: string) => contextGenesisApi.confirmContext(wsId, id),
    onSuccess: () => { void invalidate(); toast.success('Context kept') },
    onError: (e) => toast.error('Could not keep the context', { description: extractApiErrorMessage(e) }),
  })
  const merge = useMutation({
    mutationFn: ({ id, into }: { id: string; into: string }) => contextGenesisApi.mergeContext(wsId, id, into),
    onSuccess: () => { void invalidate(); toast.success('Contexts merged') },
    onError: (e) => toast.error('Could not merge', { description: extractApiErrorMessage(e) }),
  })
  const busyId = confirm.isPending ? confirm.variables : merge.isPending ? merge.variables?.id : undefined

  return (
    <div>
      <PageHeader
        icon={Boxes}
        title="Context"
        description="Your worlds — what each one holds and who can see it. Auto-discovered, never auto-imposed: keep a proposed context, or merge two that are really one."
      />

      {/* P3 — what needs you, read closely: the frontier comprehension surfaced as rich, cited cards
          (who-is-who, matter, money, deadlines, evidence). The persistent home of the comprehended threads. */}
      {wsId && <div className="mt-6"><ComprehendedThreads wsId={wsId} /></div>}

      {ctxQuery.isError ? (
        <StateBanner
          tone="error"
          title="Couldn't load your contexts"
          body={extractApiErrorMessage(ctxQuery.error)}
          action={{ label: 'Retry', onClick: () => { void ctxQuery.refetch() } }}
          className="mt-6"
        />
      ) : ctxQuery.isLoading ? (
        <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-28 rounded-lg" />)}
        </div>
      ) : groups.length === 0 ? (
        <EmptyState
          icon={Boxes}
          title="No contexts yet"
          description="Run Context setup to sweep your connected mailbox into a map of your worlds — then keep, merge or split what it finds."
          className="mt-6"
          action={<Button asChild size="sm"><Link to={`/workspaces/${wsId}/genesis`}>Start context setup</Link></Button>}
        />
      ) : (
        <div className={cn('mt-6 space-y-8', scopePendingClass(ctxQuery.isPlaceholderData))} aria-busy={ctxQuery.isPlaceholderData}>
          {groups.map((g) => (
            <section key={g.world}>
              <h2 className={cn('mb-3 text-label-xs font-semibold uppercase tracking-wider', WORLD_ACCENT[g.world].text)}>
                {g.label}
              </h2>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {g.contexts.map((c) => (
                  <ContextCard
                    key={c.id}
                    wsId={wsId}
                    ctx={c}
                    candidates={mergeCandidatesFor(c, rows)}
                    busy={busyId === c.id}
                    onKeep={() => confirm.mutate(c.id)}
                    onMerge={(into) => merge.mutate({ id: c.id, into })}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* CM4 — the living-context feed: born/decays derived from the live partition (a daily sweep will
          stream grows/supersedes here too). Only when there are contexts to have a history. */}
      {!ctxQuery.isLoading && !ctxQuery.isError && rows.length > 0 && (
        <div className="mt-10">
          <LivingContextFeed ticks={contextsToTicks(rows, Date.now())} />
        </div>
      )}

      {/* D — "who runs your life": the typed + enriched org providers (its own query; consumer excluded). */}
      {wsId && <div className="mt-10"><ProvidersPanel wsId={wsId} /></div>}

      {/* CM5 awareness + CM7 access-log — the governance surfaces (their own queries; independent of the
          partition load above). */}
      <div className="mt-10 space-y-10">
        <AwarenessTable wsId={wsId} contexts={rows} />
        <AccessLogTable wsId={wsId} />
      </div>

      <p className="mt-8 text-label-xs text-muted-foreground">
        Read + curate. Merge and split re-seed the graph (one fix repairs the cluster) and every merge is
        reversible and audited. The awareness grants and access log above are live — revoke is instant and
        quarantines anything an agent derived under a revoked grant (§10.4-b).
      </p>
    </div>
  )
}

function ContextCard({
  wsId, ctx, candidates, busy, onKeep, onMerge,
}: {
  wsId: string
  ctx: ContextRow
  candidates: ContextRow[]
  busy: boolean
  onKeep: () => void
  onMerge: (intoId: string) => void
}) {
  // Fall back gracefully if the backend ever emits a kind/status the FE type doesn't
  // yet list (runtime/type drift): a generic glyph + neutral badge beats a crash.
  const accent = WORLD_ACCENT[worldOfKind(ctx.kind)]
  const status = STATUS_BADGE[ctx.status] ?? { label: ctx.status, variant: 'outline' as const }
  const Glyph = KIND_ICON[ctx.kind] ?? Boxes
  const confidencePct = ctx.status === 'proposed' && ctx.confidence != null ? Math.round(ctx.confidence * 100) : null
  const [dossierOpen, setDossierOpen] = useState(false)

  return (
    <Card className={cn('border-t-2', accent.border, ctx.status === 'archived' && 'opacity-60')}>
      <CardContent className="p-3.5">
        <div className="flex items-center gap-2">
          <Icon icon={Glyph} size="sm" className={cn('shrink-0', accent.text)} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">{ctx.label}</span>
          <Badge variant={status.variant} className="shrink-0 text-label-xs">{status.label}</Badge>
        </div>
        <div className="mt-1.5 font-mono text-code-xs text-muted-foreground">
          {KIND_LABEL[ctx.kind] ?? ctx.kind} · {ctx.sensitivityDefault} sensitivity
          {confidencePct != null && <> · {confidencePct}% confident</>}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {/* B+C — open the engagement's inside (the dossier) */}
          <Button size="sm" variant="ghost" onClick={() => setDossierOpen(true)}>
            <Icon icon={FileText} size="xs" className="mr-1" /> Dossier
          </Button>
          <DossierDialog wsId={wsId} contextId={ctx.id} label={ctx.label} open={dossierOpen} onOpenChange={setDossierOpen} />
            {ctx.status === 'proposed' && (
              <Button size="sm" variant="outline" onClick={onKeep} disabled={busy}>
                <Icon icon={Check} size="xs" className="mr-1" /> Keep
              </Button>
            )}
            {candidates.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="ghost" disabled={busy}>
                    <Icon icon={GitMerge} size="xs" className="mr-1" /> Merge into…
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-48">
                  {candidates.map((cand) => (
                    <DropdownMenuItem key={cand.id} onSelect={() => onMerge(cand.id)}>
                      <Icon icon={ArrowRight} size="xs" className="mr-2" /> {cand.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
        </div>
      </CardContent>
    </Card>
  )
}

export default ContextManagerPage
