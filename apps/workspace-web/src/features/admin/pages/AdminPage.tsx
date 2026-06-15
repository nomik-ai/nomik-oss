// 🟦 PRESENTATION — Admin / audit log UI.
//
// Owner-gated visibility into every consequential primitive that fired in the
// workspace. Filter by primitive name, principal, outcome, and time range.
// Per WS11 §audit-log + PRODUCT-TRUST-AND-GOVERNANCE §glass-box.
//
// D15 admin delegation (auto-thresholds engine) is still backlog — surfaced
// here as a "Coming soon" tile so operators can see the placeholder.

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ScrollText, Filter } from 'lucide-react'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { adminApi, type AuditFilters, type PrincipalNameMap } from '../api/adminApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { Icon, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Input, Label, PageHeader, SimpleSelect, Spinner } from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import { useFormatters } from '@/shared/intl'

export function AdminPage() {
  const { currentWorkspace } = useWorkspaceStore()
  if (!currentWorkspace) {
    return (
      <Alert><AlertDescription>Select a workspace to view its audit log.</AlertDescription></Alert>
    )
  }
  return <AdminBody workspaceId={currentWorkspace.id} />
}

function AdminBody({ workspaceId }: { workspaceId: string }) {
  const fmt = useFormatters()
  const [filters, setFilters] = useState<AuditFilters>({ limit: 100 })
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['audit', workspaceId, filters],
    queryFn: () => adminApi.listAudit(workspaceId, filters),
    refetchInterval: 30_000,
  })

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ScrollText}
        title="Activity log"
        description="Every governed action that fired in this workspace, audited — filter by primitive, principal, outcome, or time range."
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Icon icon={Filter} size="sm" /> Filters
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <Field>
              <Label htmlFor="primitive">Primitive</Label>
              <Input
                id="primitive"
                placeholder="e.g. gdpr.export"
                value={filters.primitive ?? ''}
                onChange={(e) => setFilters((f) => ({ ...f, primitive: e.target.value || undefined }))}
              />
            </Field>
            <Field>
              <Label htmlFor="principal">Principal ID</Label>
              <Input
                id="principal"
                placeholder="UUID"
                value={filters.principalId ?? ''}
                onChange={(e) => setFilters((f) => ({ ...f, principalId: e.target.value || undefined }))}
              />
            </Field>
            <Field>
              <Label htmlFor="outcome">Outcome</Label>
              <SimpleSelect
                id="outcome"
                value={filters.outcome ?? '__any__'}
                onValueChange={(v) => setFilters((f) => ({ ...f, outcome: (v === '__any__' ? undefined : v) as AuditFilters['outcome'] }))}
                options={[
                  { value: '__any__', label: 'Any' },
                  { value: 'success', label: 'success' },
                  { value: 'denied', label: 'denied' },
                  { value: 'error', label: 'error' },
                ]}
              />
            </Field>
            <Field>
              <Label htmlFor="since">Since (ISO)</Label>
              <Input
                id="since"
                placeholder="2026-05-20T00:00:00Z"
                value={filters.since ?? ''}
                onChange={(e) => setFilters((f) => ({ ...f, since: e.target.value || undefined }))}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Entries</CardTitle>
          <CardDescription>
            {data?.entries.length ?? 0} match{data?.entries.length === 1 ? '' : 'es'}. Newest first.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading && <Spinner />}
          {isError && (
            <Alert variant="destructive">
              <AlertDescription>{extractApiErrorMessage(error)}</AlertDescription>
            </Alert>
          )}
          {!isLoading && !isError && (data?.entries ?? []).length === 0 && (
            <div className="py-8 text-center text-sm text-muted-foreground">No entries match.</div>
          )}
          {!isLoading && (data?.entries ?? []).length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-muted-foreground border-b border-border/40">
                  <tr>
                    <th className="py-2 pr-4 font-medium">When</th>
                    <th className="py-2 pr-4 font-medium">Primitive</th>
                    <th className="py-2 pr-4 font-medium">Principal</th>
                    <th className="py-2 pr-4 font-medium">Outcome</th>
                    <th className="py-2 pr-4 font-medium">Context</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/30">
                  {data!.entries.map((e) => (
                    <tr key={e.id}>
                      <td className="py-2 pr-4 text-muted-foreground">{fmt.instant(e.createdAt)}</td>
                      <td className="py-2 pr-4 font-mono text-xs">{e.primitive}</td>
                      <td className="py-2 pr-4 text-xs"><PrincipalName id={e.principalId} names={data!.principals} /></td>
                      <td className="py-2 pr-4">
                        <OutcomeBadge outcome={e.outcome} />
                      </td>
                      <td className="py-2 pr-4">
                        {e.primitive === 'connector.action'
                          ? <ConnectorProvenance ctx={e.ctx} names={data!.principals} />
                          : <ContextChips ctx={e.ctx} />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="border-dashed border-muted-foreground/30">
        <CardHeader>
          <CardTitle className="text-base">Admin delegation (D15) · coming soon</CardTitle>
          <CardDescription>
            Per D15, an owner will be able to delegate approval authority to admins and set
            per-class auto-approve thresholds (e.g. <span className="font-mono">spend &lt; €50 → auto</span>).
            Engine not built yet — backlog.
          </CardDescription>
        </CardHeader>
      </Card>
    </div>
  )
}

// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — resolve a principal id → its
// display name (from the backend name map), falling back to a short id when unresolved (e.g. the
// projection migration not yet applied, or a non-member principal).
function PrincipalName({ id, names }: { id: string | null | undefined; names: PrincipalNameMap }) {
  if (!id) return <span className="text-muted-foreground">—</span>
  const name = names[id]?.displayName
  if (name) return <span className="text-foreground">{name}</span>
  return <span className="font-mono text-muted-foreground" title={id}>{id.slice(0, 8)}…</span>
}

// The readable decision-ledger row for a connector.action: WHO the agent acted on behalf of +
// WHOSE connection it used — "a name on every action". Names come resolved from the backend map;
// the raw ctx stays available via ContextChips' Show-raw toggle for the full detail.
function ConnectorProvenance({ ctx, names }: { ctx: Record<string, unknown> | null | undefined; names: PrincipalNameMap }) {
  if (!ctx) return <span className="text-xs text-muted-foreground">—</span>
  const acting = typeof ctx.acting_principal_id === 'string' ? ctx.acting_principal_id : null
  const bound = typeof ctx.bound_principal_id === 'string' ? ctx.bound_principal_id : null
  const action = typeof ctx.action === 'string' ? ctx.action : null
  return (
    <div className="space-y-1">
      <div className="text-xs">
        <span className="text-muted-foreground">on behalf of </span>
        {acting ? <PrincipalName id={acting} names={names} /> : <span className="text-muted-foreground italic">autonomous (no waker)</span>}
      </div>
      <div className="text-xs">
        <span className="text-muted-foreground">using </span>
        {bound
          ? <><PrincipalName id={bound} names={names} /><span className="text-muted-foreground">’s personal connection</span></>
          : <span className="text-foreground">workspace-shared connection</span>}
        {action ? <span className="text-muted-foreground"> · {action}</span> : null}
      </div>
      <ContextChips ctx={ctx} />
    </div>
  )
}

function OutcomeBadge({ outcome }: { outcome: 'success' | 'denied' | 'error' }) {
  const styles = outcome === 'success'
    ? 'bg-positive-tint text-positive'
    : outcome === 'denied'
      ? 'bg-warning-tint text-warning'
      : 'bg-destructive-tint text-destructive'
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${styles}`}>{outcome}</span>
}

// Flatten one level of nesting so the common audit shape
//   { posture: { code: 'suggest', data: 'one-click', … } }
// renders as readable chips (posture.code = suggest) rather than a
// raw JSON dump in the table cell. Arrays + deeper-than-1-level objects
// fall back to JSON.stringify so we never lose information.
type Leaf = { key: string; value: string }
function flattenContext(ctx: unknown, prefix = ''): Leaf[] {
  if (ctx == null || typeof ctx !== 'object' || Array.isArray(ctx)) {
    return [{ key: prefix || 'value', value: JSON.stringify(ctx) }]
  }
  const out: Leaf[] = []
  for (const [k, v] of Object.entries(ctx as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v != null && typeof v === 'object' && !Array.isArray(v)) {
      const nested = Object.entries(v as Record<string, unknown>)
      // Only flatten one level deep — keeps chips readable. Deeper nesting
      // falls back to JSON so the value is still inspectable.
      const allLeaf = nested.every(([, vv]) => vv == null || typeof vv !== 'object' || Array.isArray(vv))
      if (allLeaf) {
        for (const [nk, nv] of nested) out.push({ key: `${key}.${nk}`, value: formatLeaf(nv) })
        continue
      }
    }
    out.push({ key, value: formatLeaf(v) })
  }
  return out
}

function formatLeaf(v: unknown): string {
  if (v == null) return '—'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

function ContextChips({ ctx }: { ctx: Record<string, unknown> | null | undefined }) {
  const [open, setOpen] = useState(false)
  if (!ctx || Object.keys(ctx).length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>
  }
  const leaves = flattenContext(ctx)
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1.5">
        {leaves.map(({ key, value }) => (
          <span
            key={key}
            className="inline-flex items-center gap-1 rounded bg-muted/40 px-1.5 py-0.5 font-mono text-code-xs leading-tight"
            title={`${key}: ${value}`}
          >
            <span className="text-muted-foreground">{key}</span>
            <span className="text-muted-foreground/60">=</span>
            <span className="max-w-[20ch] truncate text-foreground">{value}</span>
          </span>
        ))}
      </div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="text-label-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
      >
        {open ? 'Hide raw JSON' : 'Show raw JSON'}
      </button>
      {open && (
        <pre className="mt-1 rounded bg-muted/40 p-2 text-code-xs leading-snug overflow-x-auto">
          {JSON.stringify(ctx, null, 2)}
        </pre>
      )}
    </div>
  )
}
