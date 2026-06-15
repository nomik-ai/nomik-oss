import { useState } from 'react'
import { Button, Card, CardContent, Badge, Icon, Separator, LoadingState, StateBanner, EmptyState, ProgressMeter, StatusChip, Spinner } from '@nomik/ui'
import { ShieldCheck, Plus, Trash2, ChevronRight, ChevronDown } from 'lucide-react'
import { useMandates, useMandateDebits } from '../hooks/useMandates'
import { SignMandateForm } from './SignMandateForm'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import type { Mandate } from '../types'

function fmtMoney(n: number | undefined, currency?: string): string {
  if (n == null) return '—'
  return `${currency ? currency + ' ' : ''}${n.toLocaleString()}`
}

function MandateRow({
  mandate, onRevoke, isRevoking,
}: { mandate: Mandate; onRevoke: (id: string) => void; isRevoking: boolean }) {
  const [confirming, setConfirming] = useState(false)
  const [showPayments, setShowPayments] = useState(false)
  const cap = mandate.windowCap ?? 0
  const consumed = mandate.consumed ?? 0
  const pct = cap > 0 ? Math.min(100, Math.round((consumed / cap) * 100)) : 0
  const remaining = cap > 0 ? Math.max(0, cap - consumed) : null
  const window = mandate.windowKind ?? 'window'

  return (
    <div className="rounded-lg border border-border p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="font-medium">
            {mandate.agentDisplayName ?? 'Agent'} <span className="text-muted-foreground">·</span> {mandate.connectorKind}
            <span className="text-muted-foreground"> {mandate.actionName}</span>
          </div>
          <div className="text-sm text-muted-foreground">
            ≤ {fmtMoney(mandate.amountCap, mandate.currency)} per payment · ≤ {fmtMoney(mandate.windowCap, mandate.currency)} per {window}
          </div>
        </div>
        {confirming ? (
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-sm text-muted-foreground">Revoke?</span>
            <Button size="sm" variant="destructive" onClick={() => onRevoke(mandate.id)} disabled={isRevoking}>
              {isRevoking && <Spinner size="sm" className="mr-1.5" />}Yes, revoke
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)} disabled={isRevoking}>No</Button>
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setConfirming(true)} className="shrink-0">
            <Icon icon={Trash2} size="sm" className="mr-1" /> Revoke
          </Button>
        )}
      </div>

      <ProgressMeter
        label={`Mandate spend this ${window}`}
        value={consumed}
        max={cap > 0 ? cap : 1}
        valueText={`${fmtMoney(consumed, mandate.currency)} spent this ${window}${remaining != null ? ` · ${fmtMoney(remaining, mandate.currency)} left` : ''}`}
        tone={cap > 0 ? (consumed / cap > 1 ? 'over' : consumed / cap >= 0.8 ? 'warning' : 'default') : 'default'}
      />

      {mandate.payeeMatch?.mode === 'allowlist' && mandate.payeeMatch.payees.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">Payees:</span>
          {mandate.payeeMatch.payees.map((p) => <Badge key={p} variant="secondary">{p}</Badge>)}
        </div>
      )}

      {/* spend ledger — every payment this mandate made (lazy: fetched on expand) */}
      <div>
        <button
          type="button"
          aria-expanded={showPayments}
          onClick={() => setShowPayments((s) => !s)}
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          {showPayments ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Payments
        </button>
        {showPayments && <PaymentsLedger mandateId={mandate.id} currency={mandate.currency} />}
      </div>
    </div>
  )
}

function PaymentsLedger({ mandateId, currency }: { mandateId: string; currency?: string }) {
  const { data: debits = [], isLoading, error, refetch } = useMandateDebits(mandateId, true)
  if (isLoading) return <div className="mt-2"><LoadingState label="Loading payments…" /></div>
  if (error) return <div className="mt-2"><StateBanner tone="error" title="Couldn't load payments" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: () => void refetch() }} /></div>
  if (debits.length === 0) return <p className="mt-2 text-xs text-muted-foreground">No payments yet.</p>
  return (
    <div className="mt-2 space-y-1">
      {debits.map((d) => (
        <div
          key={d.id}
          className={`flex items-center gap-3 text-xs ${d.reversed ? 'text-muted-foreground line-through' : ''}`}
        >
          <span className="tabular-nums text-muted-foreground">{d.createdAt.slice(0, 16).replace('T', ' ')}</span>
          <span className="tabular-nums">{fmtMoney(d.amount, d.currency ?? currency)}</span>
          <span className="flex-1 truncate">{d.payee ?? '—'}</span>
          <StatusChip status={d.reversed ? 'warning' : 'ok'} label={d.reversed ? 'reversed' : 'ok'} />
        </div>
      ))}
    </div>
  )
}

// The operator's Mandate Center — SEE every standing spend authority in the
// workspace (with a live spend meter), SIGN new ones (bounded + allowlisted),
// and REVOKE. Mounted alongside the AutonomyDial: the dial sets how far agents
// act in general; mandates are the money-specific, named-payee authorizations.
export function MandateCenter() {
  const { mandates, isLoading, error, refetch, sign, isSigning, signError, revoke } = useMandates()
  const [signing, setSigning] = useState(false)
  // Per-row revoke feedback — only the in-flight mandate's button goes busy, not
  // every row (the hook's isRevoking is workspace-global).
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const handleRevoke = async (id: string) => {
    setRevokingId(id)
    try { await revoke(id) } finally { setRevokingId(null) }
  }

  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="flex items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 font-medium">
              <Icon icon={ShieldCheck} size="sm" className="text-primary" /> Spend mandates
            </div>
            <p className="text-sm text-muted-foreground">
              Standing authorizations for agents to pay autonomously — bounded per payment, per window, and to named payees.
            </p>
          </div>
          {!signing && (
            <Button size="sm" onClick={() => setSigning(true)} className="shrink-0">
              <Icon icon={Plus} size="sm" className="mr-1" /> Sign a mandate
            </Button>
          )}
        </div>

        {signing && (
          <SignMandateForm onSign={sign} isSigning={isSigning} signError={signError} onDone={() => setSigning(false)} />
        )}

        <Separator />

        {isLoading && <LoadingState label="Loading mandates…" />}
        {error && <StateBanner tone="error" title="Couldn't load mandates" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: () => void refetch() }} />}
        {!isLoading && !error && mandates.length === 0 && (
          <EmptyState
            icon={ShieldCheck}
            title="No spend mandates yet"
            description="Agents raise an approval for every payment until you sign one."
            variant="bare"
          />
        )}
        <div className="space-y-3">
          {mandates.map((m) => (
            <MandateRow key={m.id} mandate={m} onRevoke={handleRevoke} isRevoking={revokingId === m.id} />
          ))}
        </div>
      </CardContent>
    </Card>
  )
}
