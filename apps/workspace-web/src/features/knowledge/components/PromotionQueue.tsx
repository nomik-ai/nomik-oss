// Promotion review queue. Members see what's awaiting canon (read-only); owners
// approve/deny. Approve flips the source learning → type='standard' (the whole
// fleet then recalls it as authoritative). This is the human half of the
// "agents propose, humans verify, fleet recalls" loop.

import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Button, Callout, Card, EmptyState, ErrorState, Icon, LoadingState, Spinner, Tag, cn } from '@nomik/ui'
import { ArrowLeft, ArrowRight, Bot, Building2, Check, Globe, Inbox, ShieldCheck, X } from 'lucide-react'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { usePromotionQueue, useResolvePromotion } from '../hooks/useKnowledge'
import type { PromotionWithItem } from '../api/types'
import { TONE_ICON_CLASS, TYPE_META, formatRelative } from '../lib/knowledgeMeta'

// frame 44 — the scope ladder: a learning climbs agent → workspace → fleet, trust rising
// at each rung. Agents propose; an owner verifies; the fleet then recalls it as canon.
const SCOPE_LADDER: ReadonlyArray<{ icon: typeof Bot; label: string; trust?: string }> = [
  { icon: Bot, label: 'Agent', trust: 'trust 0.4' },
  { icon: Building2, label: 'Workspace canon' },
  { icon: Globe, label: 'Fleet-wide', trust: 'trust 0.95' },
]

function ScopeLadder() {
  return (
    <div className="rounded-lg border border-border bg-muted/30 p-3">
      <div className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">The scope ladder</div>
      <ol className="flex flex-wrap items-center gap-2">
        {SCOPE_LADDER.map((rung, i) => (
          <li key={rung.label} className="flex items-center gap-2">
            {i > 0 && <Icon icon={ArrowRight} size="xs" className="text-muted-foreground" />}
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-code-xs">
              <Icon icon={rung.icon} size="xs" className="text-muted-foreground" />
              <span className="font-medium text-foreground">{rung.label}</span>
              {rung.trust && <span className="text-muted-foreground">{rung.trust}</span>}
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-1.5 text-label-xs text-muted-foreground">Agents propose; an owner verifies; the fleet recalls it as canon — trust rises with each rung.</p>
    </div>
  )
}

function PromotionRow({
  workspaceId, promotion, isOwner, busy, onResolve,
}: {
  workspaceId: string
  promotion: PromotionWithItem
  isOwner: boolean
  busy: boolean
  onResolve: (decision: 'approve' | 'deny') => void
}) {
  const navigate = useNavigate()
  const item = promotion.item
  const meta = item ? TYPE_META[item.type] : null
  // The ladder rung this approval climbs (one per review): a standard@workspace goes
  // fleet-wide; everything else canonizes into the workspace.
  const rung = item ? (item.type === 'standard' && item.scope === 'workspace' ? 'fleet' : 'workspace') : null
  // S2 lineage — the source was superseded after the proposal; promoting the stale row
  // would canonize outdated content. Surface it loudly; the reviewer denies + re-proposes.
  const superseded = !!item && (item.status === 'superseded' || !!item.supersededBy)

  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        {meta && (
          <span className={cn('mt-0.5 shrink-0 rounded-md p-1.5', TONE_ICON_CLASS[meta.tone])}>
            <Icon icon={meta.icon} size="sm" />
          </span>
        )}
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {meta && <Tag tone={meta.tone}>{meta.label}</Tag>}
            {rung && (
              <Tag tone="signature">{rung === 'fleet' ? '→ Fleet-wide' : '→ Workspace canon'}</Tag>
            )}
            <button
              type="button"
              className="truncate text-sm font-semibold text-foreground hover:text-link hover:underline"
              onClick={() => navigate(`/workspaces/${workspaceId}/knowledge/${promotion.learningId}`)}
            >
              {item?.title?.trim() || item?.snippet.slice(0, 64) || 'Source article'}
            </button>
            <span className="text-label-xs text-muted-foreground">· proposed {formatRelative(promotion.proposedAt)}</span>
          </div>

          {item?.snippet && <p className="line-clamp-2 text-xs text-muted-foreground">{item.snippet}</p>}

          <div className="rounded-md border-l-2 border-signature/40 bg-muted/40 px-3 py-2">
            <p className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">Rationale</p>
            <p className="mt-0.5 text-sm text-foreground">{promotion.rationale}</p>
          </div>

          {!item && (
            <Callout variant="warning" size="sm">
              The source article was retired or removed — approving will have no effect.
            </Callout>
          )}

          {superseded && (
            <Callout variant="warning" size="sm">
              This article was superseded by a newer version after the proposal — deny and re-propose
              the replacement instead of canonizing stale content.
            </Callout>
          )}

          {isOwner && (
            <div className="flex items-center gap-2 pt-1">
              <Button
                size="sm"
                className="gap-1.5 bg-success text-success-foreground hover:bg-success/90"
                disabled={busy || !item}
                onClick={() => onResolve('approve')}
              >
                <Icon icon={Check} />
                Approve &amp; promote
              </Button>
              <Button variant="ghost" size="sm" className="gap-1.5" disabled={busy} onClick={() => onResolve('deny')}>
                <Icon icon={X} />
                Deny
              </Button>
              {busy && <Spinner size="sm" />}
            </div>
          )}
        </div>
      </div>
    </Card>
  )
}

export function PromotionQueue({ workspaceId, isOwner }: { workspaceId: string; isOwner: boolean }) {
  const navigate = useNavigate()
  const queue = usePromotionQueue(workspaceId, 'pending')
  const resolve = useResolvePromotion(workspaceId)
  const inFlightId = resolve.isPending ? resolve.variables?.promotionId : undefined

  const onResolve = (promotionId: string, decision: 'approve' | 'deny') => {
    resolve.mutate(
      { promotionId, decision },
      {
        onSuccess: (res) => {
          toast.success(
            decision === 'approve'
              ? res.standard ? 'Promoted to Standard — the fleet recalls it now' : 'Approved'
              : 'Promotion denied',
          )
        },
        onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not resolve'),
      },
    )
  }

  const rows = queue.data ?? []

  return (
    <div className="space-y-5">
      <Button
        variant="ghost"
        size="sm"
        className="gap-1.5 -ml-2 text-muted-foreground"
        onClick={() => navigate(`/workspaces/${workspaceId}/knowledge`)}
      >
        <Icon icon={ArrowLeft} />
        Knowledge
      </Button>

      <div className="flex items-start gap-3">
        <span className={cn('mt-0.5 shrink-0 rounded-md p-2', TONE_ICON_CLASS.signature)}>
          <Icon icon={ShieldCheck} size="md" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold leading-tight tracking-tight">Promotion review</h1>
          <p className="text-sm text-muted-foreground">
            {isOwner
              ? 'Approve a proposed article to make it a verified Standard the whole fleet treats as canon.'
              : 'Articles proposed for canon. An owner reviews and promotes them.'}
          </p>
        </div>
      </div>

      <ScopeLadder />

      {queue.isLoading ? (
        <LoadingState block label="Loading queue…" className="py-16" />
      ) : queue.isError && rows.length === 0 ? (
        // A failed fetch must not read as "Nothing awaiting review" — that hides pending
        // promotions behind a confident empty state.
        <ErrorState
          title="Couldn’t load the review queue"
          message={extractApiErrorMessage(queue.error)}
          onRetry={() => void queue.refetch()}
          className="my-8"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title="Nothing awaiting review"
          description="When someone proposes an article to canon, it lands here for an owner to verify."
        />
      ) : (
        <div className="space-y-3">
          {rows.map((p) => (
            <PromotionRow
              key={p.id}
              workspaceId={workspaceId}
              promotion={p}
              isOwner={isOwner}
              busy={inFlightId === p.id}
              onResolve={(decision) => onResolve(p.id, decision)}
            />
          ))}
        </div>
      )}
    </div>
  )
}
