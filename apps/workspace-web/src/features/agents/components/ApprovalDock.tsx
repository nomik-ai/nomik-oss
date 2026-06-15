import { useMemo, useState } from 'react'
import { Check, X, ShieldQuestion, ExternalLink, ChevronDown, Clock } from 'lucide-react'
import { Button, cn, Icon, Tag } from '@nomik/ui'
import { useUnifiedApprovals, useResolveAnyApproval, type UnifiedApproval } from '../hooks/useApprovals'

interface ApprovalDockProps {
  labelOf: (id: string) => string
  onOpenContext: (channelId: string, messageId?: string) => void
  // `standalone` (default) — the dock is its own bordered surface stacked above the composer.
  // `embedded` — render inside the composer's rounded card; drops the outer `border-t` so the
  // composer's chrome carries through and the two read as one taller composer.
  variant?: 'standalone' | 'embedded'
}

// Workspace-wide pending-approval stack — self-sources the SAME unified set as the
// nav red dot and the Approvals view (KV hire/workflow + PG connector), so all three
// always show the IDENTICAL count. Not channel-scoped: if N approvals await you, the
// composer stacks N. Up to INITIAL_VISIBLE render; the rest collapse behind "Show N more".
const INITIAL_VISIBLE = 4

const RISK_TONE: Record<UnifiedApproval['riskCategory'], React.ComponentProps<typeof Tag>['tone']> = {
  money: 'danger',
  destructive: 'danger',
  outbound: 'warning',
  release: 'warning',
  access: 'info',
  org: 'info',
  data: 'info',
}

const GATE_TONE: Record<UnifiedApproval['gateLevel'], React.ComponentProps<typeof Tag>['tone']> = {
  'human-only': 'danger',
  approval: 'warning',
  review: 'neutral',
}

export function ApprovalDock({ labelOf, onOpenContext, variant = 'standalone' }: ApprovalDockProps) {
  // Self-source the unified pending set + a backend-routing resolver — the dock,
  // the red dot, and the Approvals view can never disagree on the count.
  const { approvals } = useUnifiedApprovals()
  const { resolve, resolvingId } = useResolveAnyApproval()
  const [showAll, setShowAll] = useState(false)

  const pending = useMemo(() => approvals.filter((a) => a.status === 'pending'), [approvals])
  if (pending.length === 0) return null

  const visible = showAll ? pending : pending.slice(0, INITIAL_VISIBLE)
  const hidden = pending.length - visible.length

  // Embedded mode renders the approval as a slim per-row action surface INSIDE the composer
  // card, so the composer reads as one taller object (signature-tinted approval row + textarea
  // below sharing background, no divider between them). One line per approval: shield icon
  // · title (truncated) · risk-category tag · Approve / Deny. Click the title to open the
  // approval's origin context. Standalone mode (below) keeps the original chunky cards for
  // the legacy docked-bar UX.
  if (variant === 'embedded') {
    return (
      // Red "attention" framing so a held action can't be missed: a solid
      // destructive left bar + faint red fill, matching the red Approvals nav
      // badge ("approval = act now"). The Approve/Deny buttons keep their own
      // semantics — the red is the frame, not the action.
      <div
        className="border-l-2 border-destructive bg-destructive-tint"
        role="region" aria-label="Pending approvals" aria-live="polite" aria-atomic="true"
      >
        <ul className="divide-y divide-destructive/15">
          {visible.map((a) => (
            <li key={a.id}>
              <EmbeddedApprovalRow
                approval={a}
                labelOf={labelOf}
                resolvingId={resolvingId}
                onResolve={resolve}
                onOpenContext={onOpenContext}
              />
            </li>
          ))}
          {hidden > 0 && (
            <li>
              <button
                onClick={() => setShowAll(true)}
                className="w-full px-4 py-1.5 text-left text-label-xs font-medium text-destructive hover:bg-destructive-tint"
              >
                Show {hidden} more
              </button>
            </li>
          )}
          {showAll && pending.length > INITIAL_VISIBLE && (
            <li>
              <button
                onClick={() => setShowAll(false)}
                className="w-full px-4 py-1.5 text-left text-label-xs text-muted-foreground hover:text-foreground"
              >
                Collapse
              </button>
            </li>
          )}
        </ul>
      </div>
    )
  }

  return (
    <div
      className="border-t border-signature/40 bg-signature/5"
      role="region" aria-label="Pending approvals" aria-live="polite" aria-atomic="true"
    >
      <div className="px-4 py-2">
        <div className="flex items-center gap-1.5 text-code-xs font-semibold text-signature">
          <ShieldQuestion className="h-3.5 w-3.5" aria-hidden="true" />
          {pending.length === 1 ? 'Approval needed' : `${pending.length} approvals pending`}
        </div>

        <ul className="mt-1 max-h-[40vh] overflow-y-auto space-y-1.5">
          {visible.map((a) => (
            <li key={a.id}>
              <ApprovalCard
                approval={a}
                labelOf={labelOf}
                resolvingId={resolvingId}
                onResolve={resolve}
                onOpenContext={onOpenContext}
              />
            </li>
          ))}
        </ul>

        {hidden > 0 && (
          <button
            onClick={() => setShowAll(true)}
            className="mt-1.5 w-full rounded border border-signature/30 bg-signature/[0.04] px-2 py-1 text-label-xs font-medium text-signature hover:bg-signature/10"
          >
            Show {hidden} more
          </button>
        )}
        {showAll && pending.length > INITIAL_VISIBLE && (
          <button
            onClick={() => setShowAll(false)}
            className="mt-1.5 w-full rounded px-2 py-1 text-label-xs text-muted-foreground hover:text-foreground"
          >
            Collapse
          </button>
        )}
      </div>
    </div>
  )
}

interface ApprovalCardProps {
  approval: UnifiedApproval
  labelOf: (id: string) => string
  resolvingId: string | undefined
  onResolve: (approval: UnifiedApproval, decision: 'approve' | 'deny') => void
  onOpenContext: (channelId: string, messageId?: string) => void
}

// Slim per-row render for the dock's `embedded` mode — drops the chevron/details/origin/
// expiry chrome of ApprovalCard down to one horizontal action row that sits naturally inside
// the composer's surface. The full ApprovalCard remains for `standalone` mode below.
function EmbeddedApprovalRow({ approval: a, labelOf, resolvingId, onResolve, onOpenContext }: ApprovalCardProps) {
  const busy = resolvingId === a.id
  const title = a.action?.summary || a.evidence?.summary || a.id
  return (
    <div className="flex items-center gap-2 px-4 py-1.5">
      <Icon icon={ShieldQuestion} className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
      <button
        type="button"
        onClick={() => a.channelId && onOpenContext(a.channelId, a.messageId)}
        className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground hover:underline disabled:no-underline"
        title={`Open ${title} context`}
        disabled={!a.channelId}
      >
        {title}
      </button>
      {a.riskCategory ? (
        <Tag tone={RISK_TONE[a.riskCategory]} className="shrink-0">{a.riskCategory}</Tag>
      ) : null}
      <span className="text-code-xs text-muted-foreground shrink-0">@{labelOf(a.requesterId)}</span>
      <Button
        size="sm" variant="default"
        onClick={() => onResolve(a, 'approve')}
        disabled={busy}
        className="h-7 shrink-0"
      >
        {busy ? '…' : 'Approve'}
      </Button>
      <Button
        size="sm" variant="ghost"
        onClick={() => onResolve(a, 'deny')}
        disabled={busy}
        className="h-7 shrink-0 text-muted-foreground"
      >
        Deny
      </Button>
    </div>
  )
}

function ApprovalCard({ approval: a, labelOf, resolvingId, onResolve, onOpenContext }: ApprovalCardProps) {
  const [open, setOpen] = useState(false)
  const busy = resolvingId === a.id
  const title = a.action?.summary || a.evidence?.summary || a.id
  const previewProse = typeof a.evidence?.preview === 'string' ? a.evidence.preview : null

  return (
    <div className="rounded border border-border bg-background/70">
      {/* Compact header — always visible. */}
      <div className="flex items-start gap-2 px-2 py-1.5">
        <button
          onClick={() => setOpen((v) => !v)}
          className="flex-1 min-w-0 text-left"
          title={open ? 'Hide details' : 'Show details'}
        >
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-medium break-words">{title}</span>
            <ChevronDown
              className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')}
              aria-hidden="true"
            />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-code-xs text-muted-foreground">
            <span>@{labelOf(a.requesterId)}</span>
            <span aria-hidden="true">·</span>
            <RelativeAge iso={a.createdAt} />
            <Tag tone={RISK_TONE[a.riskCategory]} className="ml-0.5">{a.riskCategory}</Tag>
            {a.gateLevel !== 'review' && <Tag tone={GATE_TONE[a.gateLevel]}>{a.gateLevel}</Tag>}
          </div>
        </button>
        <div className="flex gap-1 shrink-0">
          <Button size="sm" variant="default" className="h-7 px-2" disabled={busy} onClick={() => onResolve(a, 'approve')}>
            <Check className="h-3.5 w-3.5 mr-1" /> Approve
          </Button>
          <Button size="sm" variant="outline" className="h-7 px-2" disabled={busy} onClick={() => onResolve(a, 'deny')}>
            <X className="h-3.5 w-3.5 mr-1" /> Deny
          </Button>
        </div>
      </div>

      {/* Expanded detail — full context for an informed decision. */}
      {open && (
        <div className="border-t border-border/60 px-2 py-1.5 space-y-1.5 text-xs">
          <ActionDetail action={a.action} hire={a.hire} />

          {previewProse && (
            <div>
              <div className="mb-0.5 text-label-xs font-medium text-muted-foreground">Evidence</div>
              <div className="max-h-44 overflow-y-auto rounded border border-border bg-background/60 p-2 text-muted-foreground whitespace-pre-wrap break-words">
                {previewProse}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            <ExpiresIn iso={a.expiresAt} />
            {a.channelId && (
              <button
                onClick={() => onOpenContext(a.channelId as string, a.messageId)}
                className="inline-flex items-center gap-1 text-label-xs hover:text-foreground"
                title="Jump to the message that requested this"
              >
                View message <Icon icon={ExternalLink} size="xs" />
              </button>
            )}
          </div>

          {a.audit.length > 1 && (
            <div>
              <div className="mb-0.5 text-label-xs font-medium text-muted-foreground">History</div>
              <ul className="space-y-0.5 text-code-xs text-muted-foreground">
                {a.audit.slice(-3).map((entry, i) => (
                  <li key={`${entry.at}-${i}`}>
                    <span className="font-mono">{entry.event}</span>
                    {entry.by && <span> by @{labelOf(entry.by)}</span>}
                    <span> · </span>
                    <RelativeAge iso={entry.at} />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Kind-aware action detail — what the operator is actually approving. For
// connector.action we surface the connector + action + input payload (the
// platform will replay this server-side on approve). agent.hire shows the role
// + expertise. adhoc/workflow.activate fall back to the input blob.
function ActionDetail({ action, hire }: { action: UnifiedApproval['action']; hire?: UnifiedApproval['hire'] }) {
  if (action.kind === 'connector.action') {
    return (
      <div>
        <div className="mb-0.5 text-label-xs font-medium text-muted-foreground">Action</div>
        <div className="flex flex-wrap items-center gap-1.5">
          {action.connectorKind && <Tag tone="brand" mono>{action.connectorKind}</Tag>}
          {action.actionName && <Tag tone="neutral" mono>{action.actionName}</Tag>}
        </div>
        {/* CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — show WHOSE account this
            touches before the approver decides. Personal ⇒ name the provider account; workspace ⇒
            say so plainly. Absent on non-connector / pre-provenance rows → nothing renders. */}
        {action.actingScope === 'personal' ? (
          <div className="mt-1 text-label-xs text-muted-foreground">
            Acts as a <span className="font-medium text-foreground">personal</span> connection
            {action.actingAccountEmail ? <> — <span className="font-medium text-foreground">{action.actingAccountEmail}</span></> : null}
          </div>
        ) : action.actingScope === 'workspace' ? (
          <div className="mt-1 text-label-xs text-muted-foreground">Acts as the <span className="font-medium text-foreground">workspace</span> connection (shared)</div>
        ) : null}
        {action.input !== undefined && action.input !== null && (
          <pre className="mt-1 max-h-44 overflow-y-auto rounded border border-border bg-background/60 p-2 text-code-xs text-muted-foreground whitespace-pre-wrap break-words">
            {safeStringify(action.input)}
          </pre>
        )}
      </div>
    )
  }
  if (action.kind === 'agent.hire' && hire) {
    return (
      <div>
        <div className="mb-0.5 text-label-xs font-medium text-muted-foreground">Hire</div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Tag tone="brand">{hire.role}</Tag>
          {hire.expertise.map((e) => (
            <Tag key={e} tone="neutral" mono>{e}</Tag>
          ))}
        </div>
      </div>
    )
  }
  if (action.input !== undefined && action.input !== null) {
    return (
      <div>
        <div className="mb-0.5 text-label-xs font-medium text-muted-foreground">Input</div>
        <pre className="max-h-44 overflow-y-auto rounded border border-border bg-background/60 p-2 text-code-xs text-muted-foreground whitespace-pre-wrap break-words">
          {safeStringify(action.input)}
        </pre>
      </div>
    )
  }
  return null
}

function RelativeAge({ iso }: { iso: string }) {
  const label = useMemo(() => formatRelative(iso), [iso])
  return <span title={iso}>{label}</span>
}

function ExpiresIn({ iso }: { iso: string }) {
  const ms = new Date(iso).getTime() - Date.now()
  if (!Number.isFinite(ms)) return null
  const expired = ms <= 0
  return (
    <span className={cn('inline-flex items-center gap-1 text-label-xs', expired && 'text-destructive')} title={iso}>
      <Icon icon={Clock} size="xs" />
      {expired ? 'expired' : `expires in ${formatDuration(ms)}`}
    </span>
  )
}

function formatRelative(iso: string): string {
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return iso
  const diff = Date.now() - t
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return `${Math.floor(diff / 86_400_000)}d ago`
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return '<1m'
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`
  return `${Math.floor(ms / 86_400_000)}d`
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}
