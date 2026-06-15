// APPROVAL-FLOW-REDESIGN v0.4 + Money surfaces — "Granted permissions & money".
//
// The operational home for authorizations + autonomous spend, where the operator
// already works (workspace-web). Four stacked sections:
//   1. Needs attention — crash-leaked mandate reservations to verify (Verify/Reverse).
//   2. Spend mandates  — signed grants WITH the money envelope (per-payment + window
//                        cap, live spend meter, payee allowlist) + revoke.
//   3. Standing permissions — plain (source='auto') grants: verb × connector × revoke.
//   4. Payments — the workspace-wide feed of every mandate payment (reversed-flagged).
//
// Polls every 30s so changes from another tab / the sweep surface here too.

import { useMemo, useState } from 'react'
import { ShieldCheck, X as XIcon, Trash2, AlertTriangle, CreditCard, Plus } from 'lucide-react'
import { Button, ErrorState, cn, Icon, SignMandateForm, StatusChip, TooltipHint, type MandateFormSubmit } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { timeAgo } from '@/shared/lib/time'
import { useGrants, useRevokeGrant, type ActionGrant } from '../hooks/useGrants'
import { usePayments, useStaleReservations, useResolveReservation, useSignMandate, type StaleReservation } from '../hooks/useMoney'
import { useAgents } from '../hooks/useAgentMessaging'
import { useConfirm } from '@/shared/hooks/useConfirm'

interface GrantsViewProps {
  labelOf: (id: string) => string
  className?: string
  onClose?: () => void
}

const VERB_TONE: Record<string, { label: string; cls: string }> = {
  send: { label: 'SEND', cls: 'border-signature/60 text-signature' },
  write: { label: 'WRITE', cls: 'border-border text-muted-foreground' },
  admin: { label: 'ADMIN', cls: 'border-destructive/60 text-destructive' },
}

function fmtMoney(n: number | null | undefined, currency?: string): string {
  if (n == null) return '—'
  return `${currency ? currency + ' ' : ''}${n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`
}

function VerbBadge({ verb }: { verb: string }) {
  const tone = VERB_TONE[verb.toLowerCase()] ?? { label: verb.toUpperCase(), cls: 'border-border text-muted-foreground' }
  return (
    <span className={cn('shrink-0 rounded border px-1.5 py-0.5 text-label-xs font-bold uppercase tracking-wide', tone.cls)}>
      {tone.label}
    </span>
  )
}

function SectionLabel({ icon, title, count, tone }: { icon: typeof ShieldCheck; title: string; count?: number; tone?: 'warn' }) {
  return (
    <div className="flex items-center gap-2 px-0.5 pt-1">
      <Icon icon={icon} size="xs" className={tone === 'warn' ? 'text-warning' : 'text-muted-foreground'} />
      <h3 className={cn('text-xs font-semibold uppercase tracking-wide', tone === 'warn' ? 'text-warning' : 'text-muted-foreground')}>
        {title}
      </h3>
      {count != null && <span className="text-xs text-muted-foreground/70">{count}</span>}
    </div>
  )
}

// ── 1. Needs attention — a crash-leaked reservation to verify ────────────────
function NeedsAttentionRow({ r, labelOf, onResolve, busy }: {
  r: StaleReservation
  labelOf: (id: string) => string
  onResolve: (dispatchId: string, grantId: string, outcome: 'confirm' | 'reverse') => void
  busy: boolean
}) {
  const who = labelOf(r.requesterId) || 'An agent'
  return (
    <div className="rounded-md border border-warning/40 bg-warning-tint/40 px-3 py-2.5 space-y-2">
      <div className="text-sm">
        <span className="font-semibold text-foreground">{who}</span> reserved{' '}
        <span className="font-semibold text-foreground">{fmtMoney(r.amount, r.currency)}</span>
        {r.payee && <> to <span className="font-medium">{r.payee}</span></>}
        {r.connectorKind && <> via {r.connectorKind}</>} but the action never confirmed — likely a crash mid-payment.
      </div>
      <div className="text-xs text-muted-foreground">Reserved {timeAgo(r.reservedAt)}. The budget is held. Check the provider whether it went through.</div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => onResolve(r.dispatchId, r.grantId, 'confirm')}>
          It went through (keep)
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} className="text-destructive hover:bg-destructive-tint" onClick={() => onResolve(r.dispatchId, r.grantId, 'reverse')}>
          It didn't (refund)
        </Button>
      </div>
    </div>
  )
}

// ── 2. Spend mandate — a signed grant with the money envelope ────────────────
function MandateRow({ m, labelOf, onRevoke }: {
  m: ActionGrant
  labelOf: (id: string) => string
  onRevoke: (id: string) => void
}) {
  const who = labelOf(m.requesterId) || m.requesterId
  const cap = m.windowCap ?? 0
  const used = m.consumed ?? 0
  const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0
  return (
    <div className="rounded-md border border-border bg-surface-1 px-3 py-2.5 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-2">
            <Avatar id={m.requesterId} label={who} className="size-4" />
            <span className="text-sm font-semibold text-foreground">{who}</span>
            <span className="text-xs text-muted-foreground">may pay via</span>
            <span className="text-sm font-medium text-foreground">{m.connectorKind}</span>
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            ≤ {fmtMoney(m.amountCap, m.currency)} per payment · ≤ {fmtMoney(m.windowCap, m.currency)} per {m.windowKind ?? 'window'}
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={() => onRevoke(m.id)} className="shrink-0 text-destructive hover:bg-destructive-tint" title="Revoke this mandate">
          <Icon icon={Trash2} size="xs" className="mr-1" /> Revoke
        </Button>
      </div>
      <div className="space-y-1">
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-signature transition-all" style={{ width: `${pct}%` }} />
        </div>
        <div className="text-xs text-muted-foreground">
          {fmtMoney(used, m.currency)} of {fmtMoney(cap, m.currency)} this {m.windowKind ?? 'window'}
          {cap > 0 && <> · {fmtMoney(Math.max(0, cap - used), m.currency)} left</>}
        </div>
      </div>
      {m.payeeMatch?.mode === 'allowlist' && m.payeeMatch.payees.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <span className="text-muted-foreground">Payees:</span>
          {m.payeeMatch.payees.map((p) => (
            <span key={p} className="rounded border border-border px-1.5 py-0.5 text-muted-foreground">{p}</span>
          ))}
        </div>
      )}
    </div>
  )
}

// ── 3. Standing grant — a plain (non-money) authorization ────────────────────
function GrantRow({ grant, labelOf, onRevoke }: {
  grant: ActionGrant
  labelOf: (id: string) => string
  onRevoke: (id: string) => void
}) {
  const who = labelOf(grant.requesterId) || grant.requesterId
  return (
    <div className="flex items-start gap-3 rounded-md border border-border bg-surface-1 px-3 py-2.5">
      <Avatar id={grant.requesterId} label={who} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="text-sm font-semibold text-foreground">{who}</span>
          <span className="text-xs text-muted-foreground">can</span>
          <VerbBadge verb={grant.verb} />
          <span className="text-xs text-muted-foreground">on</span>
          <span className="text-sm font-medium text-foreground">{grant.connectorKind}</span>
          <span className="text-xs font-mono text-muted-foreground/80">{grant.actionName}</span>
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          Granted by <span className="text-foreground">{labelOf(grant.grantedBy) || grant.grantedBy}</span> · {timeAgo(grant.grantedAt)}
          {grant.expiresAt && <> · expires <span title={grant.expiresAt}>{timeAgo(grant.expiresAt)}</span></>}
        </div>
      </div>
      <Button variant="ghost" size="sm" onClick={() => onRevoke(grant.id)} className="shrink-0 text-destructive hover:bg-destructive-tint" title="Revoke this standing permission">
        <Icon icon={Trash2} size="xs" className="mr-1" /> Revoke
      </Button>
    </div>
  )
}

export function GrantsView({ labelOf, className, onClose }: GrantsViewProps) {
  const { data: grants = [], isLoading, error, refetch } = useGrants()
  const { data: stale = [] } = useStaleReservations()
  const { data: payments = [] } = usePayments()
  const { data: agents = [] } = useAgents()
  const revoke = useRevokeGrant()
  const resolve = useResolveReservation()
  const sign = useSignMandate()
  const confirm = useConfirm()
  const [showPayments, setShowPayments] = useState(false)
  const [signing, setSigning] = useState(false)

  const mandates = useMemo(() => grants.filter((g) => g.source === 'signed'), [grants])
  const standing = useMemo(() => grants.filter((g) => g.source !== 'signed'), [grants])

  const handleRevoke = async (id: string) => {
    if (revoke.isPending) return
    if (!(await confirm({ title: 'Revoke this grant?', body: 'The agent will need a fresh approval the next time it wants to do this.', tone: 'destructive', confirmLabel: 'Revoke' }))) return
    revoke.mutate({ id, reason: 'revoked via Grants panel' })
  }
  const handleResolve = async (dispatchId: string, grantId: string, outcome: 'confirm' | 'reverse') => {
    if (resolve.isPending) return
    const ok = outcome === 'reverse'
      ? await confirm({ title: 'Refund this reservation?', body: 'Only do this if you confirmed at the provider that the payment did NOT go through. The budget will be freed.', tone: 'destructive', confirmLabel: 'Refund' })
      : await confirm({ title: 'Keep this spend?', body: 'Confirm only if the payment DID go through. The budget stays consumed.', confirmLabel: 'Keep spend' })
    if (!ok) return
    resolve.mutate({ dispatchId, grantId, outcome })
  }

  return (
    <div className={cn('flex h-full flex-col', className)}>
      <header className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Icon icon={ShieldCheck} size="sm" className="text-signature" />
          <h2 className="text-sm font-semibold text-foreground">Permissions & money</h2>
        </div>
        {onClose && (
          <TooltipHint label="Close">
            <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
              <Icon icon={XIcon} size="sm" />
            </Button>
          </TooltipHint>
        )}
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
        {error && (
          <ErrorState
            title="Couldn’t load grants & mandates"
            message={error instanceof Error ? error.message : String(error)}
            onRetry={() => refetch()}
          />
        )}

        {/* 1. Needs attention (urgent) */}
        {stale.length > 0 && (
          <section className="space-y-2">
            <SectionLabel icon={AlertTriangle} title="Needs attention" count={stale.length} tone="warn" />
            {stale.map((r) => (
              <NeedsAttentionRow key={r.dispatchId} r={r} labelOf={labelOf} onResolve={handleResolve} busy={resolve.isPending} />
            ))}
          </section>
        )}

        {/* 2. Spend mandates — always shown so the operator can sign the first one */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <SectionLabel icon={CreditCard} title="Spend mandates" count={mandates.length} />
            {!signing && (
              <Button size="sm" variant="outline" onClick={() => setSigning(true)}>
                <Icon icon={Plus} size="xs" className="mr-1" /> Sign a mandate
              </Button>
            )}
          </div>
          {signing && (
            <SignMandateForm
              agents={agents.map((a) => ({ id: a.id, name: a.alias || a.id }))}
              onSign={async (body: MandateFormSubmit) => { await sign.mutateAsync(body); setSigning(false) }}
              submitting={sign.isPending}
              errorMessage={sign.error ? (sign.error instanceof Error ? sign.error.message : String(sign.error)) : null}
              onCancel={() => setSigning(false)}
            />
          )}
          {mandates.map((m) => <MandateRow key={m.id} m={m} labelOf={labelOf} onRevoke={handleRevoke} />)}
          {!signing && mandates.length === 0 && (
            <p className="px-0.5 text-xs text-muted-foreground">
              No spend mandates yet. Sign one to let an agent pay autonomously up to a cap.
            </p>
          )}
        </section>

        {/* 3. Standing permissions */}
        {standing.length > 0 && (
          <section className="space-y-2">
            <SectionLabel icon={ShieldCheck} title="Standing permissions" count={standing.length} />
            {standing.map((g) => <GrantRow key={g.id} grant={g} labelOf={labelOf} onRevoke={handleRevoke} />)}
          </section>
        )}

        {/* 4. Payments feed */}
        {payments.length > 0 && (
          <section className="space-y-1.5">
            <button type="button" onClick={() => setShowPayments((s) => !s)} className="flex w-full items-center gap-2 px-0.5 pt-1 text-left">
              <Icon icon={CreditCard} size="xs" className="text-muted-foreground" />
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Payments</h3>
              <span className="text-xs text-muted-foreground/70">{payments.length}</span>
              <span className="ml-auto text-xs text-muted-foreground/70">{showPayments ? 'hide' : 'show'}</span>
            </button>
            {showPayments && payments.map((p) => (
              <div key={p.id} className={cn('flex items-center gap-3 px-1 text-xs', p.reversed && 'text-muted-foreground line-through')}>
                <span className="tabular-nums text-muted-foreground whitespace-nowrap">{p.createdAt.slice(0, 16).replace('T', ' ')}</span>
                <span className="tabular-nums">{fmtMoney(p.amount, p.currency)}</span>
                <span className="flex-1 truncate">{p.payee ?? '—'}</span>
                <span className="text-muted-foreground">{p.agentDisplayName ?? ''}</span>
                <StatusChip status={p.reversed ? 'offline' : 'ok'} label={p.reversed ? 'reversed' : 'ok'} />
              </div>
            ))}
          </section>
        )}

        {isLoading && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="size-2 animate-pulse rounded-full bg-muted-foreground" /> Loading…
          </div>
        )}
      </div>

      {(revoke.isError || resolve.isError) && (
        <footer className="border-t border-border bg-destructive-tint px-4 py-2 text-xs text-destructive">
          {revoke.isError ? `Revoke failed: ${revoke.error instanceof Error ? revoke.error.message : String(revoke.error)}` : ''}
          {resolve.isError ? `Resolve failed: ${resolve.error instanceof Error ? resolve.error.message : String(resolve.error)}` : ''}
        </footer>
      )}
    </div>
  )
}

// useActiveGrantCount lives in hooks/useGrants.ts so SurfaceList imports it WITHOUT
// pulling this chunk eagerly (keeps GrantsView lazy-loaded by AgentMessagingLayout).
