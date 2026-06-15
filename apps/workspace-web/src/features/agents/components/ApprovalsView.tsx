// ACTION-APPROVAL-GATE.md — the SINGLE approval surface for the whole workspace.
//
// Unifies BOTH approval ledgers so the operator has one place to decide:
//   - connector-gate holds (PG / workspaces-api) — spend, outbound, deploy, …
//   - hire & workflow approvals (KV board / runtime-api) — request_agent, workflow steps.
// NDB-0 — one ledger: every row is a PG action_approval record and every resolve
// POSTs to workspaces-api (the _src dual-routing died with the KV store).
//
// First-class operator UX (matches the Board's quality), NOT a read-only log:
//   - Pending approvals sort to the top with Approve/Deny actions (the platform
//     executes the held action server-side on approve, D-AG-5).
//   - Each row shows risk · action · who · when · context/evidence · expiry.
//   - Resolved approvals collapse to a receipt (decision · by-whom · when · result).
// The red-dot badge on the Approvals nav is driven by the same combined pending count.

import { Fragment, useMemo } from 'react'
import { ShieldCheck, CircleSlash, AlertTriangle, Loader2, Check, X, Hash, ArrowUpRight, ArrowRight } from 'lucide-react'
import { Button, cn, Icon } from '@nomik/ui'
import type { ApprovalRecord, ApprovalStatus, RiskCategory } from '@nomik/platform'
import { Avatar } from '@/shared/components/ui/avatar'
import { timeAgo } from '@/shared/lib/time'
import { useFormatters, formatInstant, type FormatContext } from '@/shared/intl'
import { useUnifiedApprovals, useResolveAnyApproval, type UnifiedApproval } from '../hooks/useApprovals'

interface ApprovalsViewProps {
  labelOf: (id: string) => string
  channelLabelOf: (channelId: string) => string
  onOpenChannel: (channelId: string) => void
  className?: string
  // Exit the approvals view (the header X) — returns to the chat. Same affordance as the workspace panel's close.
  onClose?: () => void
}

// Strip ONLY the `channel.` NATS routing artifact (ask_user leaks it). The `dm.`
// prefix is the canonical DM channel id the nav + labeller need — stripping it
// turned `dm.<a>.<b>` into a bare id that 404'd the feed. Matches routeChannelId.
const bareChannel = (cid: string): string => cid.replace(/^channel\./, '')

function abs(iso: string, ctx: FormatContext): string {
  try { return formatInstant(iso, ctx) } catch { return iso }
}

// "in #channel" — a real jump link to where the agent raised the action.
function ChannelLink({ channelId, channelLabelOf, onOpenChannel }: {
  channelId: string; channelLabelOf: (c: string) => string; onOpenChannel: (c: string) => void
}) {
  const bare = bareChannel(channelId)
  return (
    <button
      type="button"
      onClick={() => onOpenChannel(bare)}
      className="inline-flex items-center gap-0.5 rounded text-link hover:underline"
      title={`Open ${channelLabelOf(bare)}`}
    >
      <Icon icon={Hash} size="xs" />
      {channelLabelOf(bare)}
      <Icon icon={ArrowUpRight} size="xs" className="opacity-60" />
    </button>
  )
}

const RISK_LABEL: Record<RiskCategory, string> = {
  money: 'Spend', outbound: 'Outbound', destructive: 'Destructive',
  access: 'Access', org: 'Org', release: 'Release', data: 'Data',
}
const HIGH_RISK = new Set<RiskCategory>(['money', 'destructive', 'release'])

function RiskBadge({ category }: { category: RiskCategory }) {
  const high = HIGH_RISK.has(category)
  return (
    <span className={cn(
      'shrink-0 rounded border px-1.5 py-0.5 text-label-xs font-bold uppercase tracking-wide',
      high ? 'border-signature/60 text-signature' : 'border-border text-muted-foreground',
    )}>
      {RISK_LABEL[category]}
    </span>
  )
}

const STATUS_META: Record<ApprovalStatus, { label: string; cls: string }> = {
  pending: { label: 'Pending', cls: 'text-warning' },
  approved: { label: 'Approved', cls: 'text-link' },
  'carrying-out': { label: 'Running', cls: 'text-link' },
  executed: { label: 'Executed', cls: 'text-success' },
  denied: { label: 'Denied', cls: 'text-muted-foreground' },
  expired: { label: 'Expired', cls: 'text-muted-foreground' },
  failed: { label: 'Failed', cls: 'text-destructive' },
  cancelled: { label: 'Cancelled', cls: 'text-muted-foreground' },
}

// frame 36 — the explicit approval lifecycle. The happy path is a 4-state machine; everything
// else is a terminal. Rendered as a persistent banner so the operator can read where any row sits.
const LIFECYCLE: ApprovalStatus[] = ['pending', 'approved', 'carrying-out', 'executed']
const TERMINALS: ApprovalStatus[] = ['denied', 'expired', 'cancelled', 'failed']

function ApprovalLifecycle() {
  return (
    <div className="shrink-0 border-b border-border px-4 py-2">
      <div className="flex flex-wrap items-center gap-1.5 text-code-xs">
        {LIFECYCLE.map((s, i) => (
          <Fragment key={s}>
            {i > 0 && <Icon icon={ArrowRight} size="xs" className="text-muted-foreground/50" />}
            <span className={cn('rounded bg-muted px-1.5 py-0.5 font-medium', STATUS_META[s].cls)}>{STATUS_META[s].label}</span>
          </Fragment>
        ))}
        <span className="text-muted-foreground/40">·</span>
        <span className="text-muted-foreground">ends: {TERMINALS.map((s) => STATUS_META[s].label).join(' · ')}</span>
      </div>
      <p className="mt-1 text-label-xs text-muted-foreground">First click wins · you can&apos;t approve your own request · auto-expires after 24h.</p>
    </div>
  )
}

// Defensive on `action`: the unified list also carries KV board approvals, whose
// older/legacy rows can arrive without a canonical `action` object. Fall back
// through evidence → id rather than crash (matches the dock's row renderer).
function actionTitle(a: ApprovalRecord): string {
  return a.action?.summary
    || `${a.action?.connectorKind ?? ''}.${a.action?.actionName ?? ''}`.replace(/^\.|\.$/g, '')
    || a.evidence?.summary
    || a.id
}

// A compact, credential-safe preview of the held call (e.g. the method/args).
function evidencePreview(a: ApprovalRecord): string | undefined {
  if (a.evidence?.summary && a.evidence.summary !== actionTitle(a)) return a.evidence.summary
  const input = a.action?.input
  if (input && typeof input === 'object') {
    try { return JSON.stringify(input) } catch { return undefined }
  }
  return undefined
}

type RowContext = Pick<ApprovalsViewProps, 'labelOf' | 'channelLabelOf' | 'onOpenChannel'>

function PendingRow({ a, ctx, onResolve, resolvingId }: {
  a: UnifiedApproval
  ctx: RowContext
  onResolve: (a: UnifiedApproval, d: 'approve' | 'deny') => void
  resolvingId?: string
}) {
  const fmt = useFormatters()
  const busy = resolvingId === a.id
  const preview = evidencePreview(a)
  return (
    <div className="flex items-start gap-3 border-b border-border px-4 py-3 hover:bg-accent/40">
      <Avatar id={a.requesterId} label={ctx.labelOf(a.requesterId)} size="sm" className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-2">
          <RiskBadge category={a.riskCategory} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{actionTitle(a)}</span>
        </div>
        {preview ? <div className="mb-1 line-clamp-2 break-words rounded bg-muted px-1.5 py-1 font-mono text-code-xs text-foreground/80">{preview}</div> : null}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-code-xs text-muted-foreground">
          <span className="text-foreground/80">@{ctx.labelOf(a.requesterId)}</span>
          {a.channelId ? <><span>·</span><ChannelLink channelId={a.channelId} channelLabelOf={ctx.channelLabelOf} onOpenChannel={ctx.onOpenChannel} /></> : null}
          <span title={abs(a.createdAt, fmt.ctx)}>· {timeAgo(a.createdAt, fmt.ctx)}</span>
          {a.expiresAt ? <span title={abs(a.expiresAt, fmt.ctx)}>· expires {timeAgo(a.expiresAt, fmt.ctx)}</span> : null}
        </div>
      </div>
      <div className="flex shrink-0 gap-1">
        <Button size="sm" variant="default" className="h-7 px-2" disabled={busy} onClick={() => onResolve(a, 'approve')}>
          <Check className="mr-1 h-3.5 w-3.5" /> Approve
        </Button>
        <Button size="sm" variant="outline" className="h-7 px-2" disabled={busy} onClick={() => onResolve(a, 'deny')}>
          <X className="mr-1 h-3.5 w-3.5" /> Deny
        </Button>
      </div>
    </div>
  )
}

function ResolvedRow({ a, ctx }: { a: ApprovalRecord; ctx: RowContext }) {
  const fmt = useFormatters()
  // Tolerate thin/legacy KV rows (unknown status, no audit array).
  const meta = STATUS_META[a.status] ?? { label: a.status ?? 'unknown', cls: 'text-muted-foreground' }
  const decided = a.audit?.find((e) => e.event === 'approved' || e.event === 'denied')
  const failed = a.audit?.find((e) => e.event === 'failed')
  return (
    <div className="flex items-baseline gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground">
      <Avatar id={a.requesterId} label={ctx.labelOf(a.requesterId)} size="sm" className="shrink-0 self-center" />
      <RiskBadge category={a.riskCategory} />
      <span className={cn('shrink-0 font-semibold', meta.cls)}>{meta.label}</span>
      <span className="min-w-0 flex-1 truncate text-foreground/80">{actionTitle(a)}</span>
      <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
        @{ctx.labelOf(a.requesterId)}
        {a.channelId ? <ChannelLink channelId={a.channelId} channelLabelOf={ctx.channelLabelOf} onOpenChannel={ctx.onOpenChannel} /> : null}
        {decided?.by ? <span>· by @{ctx.labelOf(decided.by)}</span> : null}
        {a.decidedAt ? <span title={abs(a.decidedAt, fmt.ctx)}>· {timeAgo(a.decidedAt, fmt.ctx)}</span> : null}
      </span>
      {failed?.detail ? <span className="w-full pl-7 text-destructive">{failed.detail}</span> : null}
      {decided?.detail ? <span className="w-full pl-7 italic">{decided.detail}</span> : null}
    </div>
  )
}

export function ApprovalsView({ labelOf, channelLabelOf, onOpenChannel, className, onClose }: ApprovalsViewProps) {
  // One unified source for both ledgers (PG connector-gate + KV board hire/workflow)
  // and one resolver that routes each decision to the right backend. The view holds
  // no transport knowledge — it just renders and decides display order.
  const { approvals: merged, isLoading, isError } = useUnifiedApprovals()
  const { resolve: handleResolve, resolvingId } = useResolveAnyApproval()
  const ctx: RowContext = { labelOf, channelLabelOf, onOpenChannel }

  // Oldest-waiting first for pending (longest hold at the top); newest decision
  // first for the resolved log.
  const pending = useMemo(
    () => merged.filter((a) => a.status === 'pending').sort((x, y) => x.createdAt.localeCompare(y.createdAt)),
    [merged],
  )
  const resolved = useMemo(
    () => merged.filter((a) => a.status !== 'pending').sort((x, y) => y.createdAt.localeCompare(x.createdAt)),
    [merged],
  )

  // Only show a full loading/error screen when there's nothing in hand — a PG
  // fetch hiccup must never hide KV approvals already loaded from the board.
  const showLoading = isLoading && merged.length === 0
  const showError = isError && merged.length === 0

  return (
    <div className={cn('flex flex-col min-h-0', className)}>
      <div className="h-12 shrink-0 border-b border-border-highlight-soft flex items-center gap-2 px-4 bg-muted/10">
        <Icon icon={ShieldCheck} className="text-primary" />
        <span className="font-semibold">Approvals</span>
        {pending.length > 0 && (
          <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-warning px-1.5 text-label-xs font-semibold text-warning-foreground">
            {pending.length}
          </span>
        )}
        <span className="text-code-xs text-muted-foreground">actions held for your decision — spend, outbound, deploys, hires &amp; workflows</span>
        {onClose && (
          <>
            <div className="flex-1" />
            <Button variant="ghost" size="icon-sm" aria-label="Close approvals" onClick={onClose}>
              <Icon icon={X} />
            </Button>
          </>
        )}
      </div>

      <ApprovalLifecycle />

      {showLoading ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Icon icon={Loader2} className="animate-spin" /> Loading approvals…
        </div>
      ) : showError ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center text-muted-foreground">
          <Icon icon={AlertTriangle} size="2xl" className="mb-3 opacity-40" />
          <p className="text-sm">Couldn’t load approvals.</p>
        </div>
      ) : merged.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center text-muted-foreground">
          <Icon icon={CircleSlash} size="2xl" className="mb-3 opacity-40" />
          <p className="text-sm">Nothing waiting on you.</p>
          <p className="text-xs mt-1">When an agent needs your sign-off — a consequential connector action (spend, outbound, deploy…), a new hire, or a workflow — it’s held here for your decision.</p>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          {pending.length > 0 && (
            <>
              <div className="px-4 pt-3 pb-1 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Awaiting your decision
              </div>
              {pending.map((a) => (
                <PendingRow key={a.id} a={a} ctx={ctx} onResolve={handleResolve} resolvingId={resolvingId} />
              ))}
            </>
          )}
          {resolved.length > 0 && (
            <>
              <div className="px-4 pt-4 pb-1 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Decision log
              </div>
              {resolved.map((a) => <ResolvedRow key={a.id} a={a} ctx={ctx} />)}
            </>
          )}
        </div>
      )}
    </div>
  )
}
