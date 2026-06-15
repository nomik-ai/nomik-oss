// next-UX R4 (records agent layer · Phase B — docs/specs/RECORDS-GOVERNANCE-SPEC.md). The workspace-WIDE
// review & revoke feed: every recent agent write across all object types, newest-first, each openable and
// (for edits) one-click revocable. The governance counterpart to the per-record timeline — a human
// overseeing autonomy sees, in one place, what agents did and can undo it. Reads GET /records/activity;
// revoke reuses the per-record compensating-write loop (useRevokeRecordEvent).
import { toast } from 'sonner'
import { Bot, ExternalLink, Undo2 } from 'lucide-react'
import { Button, EmptyState, Icon, Skeleton, TooltipHint } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { relativeTime } from '@/shared/lib/relativeTime'
import { eventSummary } from '@/shared/records-view/recordEvents'
import { useRecordActivity, useRevokeRecordEvent } from '../hooks/useRecords'
import type { RecordActivityItem } from '../api/types'

const lower = (s: string): string => (s.length ? s.charAt(0).toLowerCase() + s.slice(1) : s)

/** Changed field keys an 'updated' event carries — the delta map keys, or the legacy `changed` array. */
const changedKeys = (payload: Record<string, unknown>): string[] => {
  const d = payload?.delta
  if (d && typeof d === 'object' && !Array.isArray(d)) return Object.keys(d as object)
  const c = payload?.changed
  return Array.isArray(c) ? c.filter((x): x is string => typeof x === 'string') : []
}

// `onOpenRecord` is OWNED BY THE HOST (the governance rail): the feed lives inside a popover, so any
// state held here dies the moment the popover dismisses — the host keeps the opened record alive.
export function AgentActivityFeed({ wsId, onOpenRecord }: { wsId: string; onOpenRecord: (item: RecordActivityItem) => void }) {
  const feed = useRecordActivity(wsId, 'agent')
  const items = (feed.data?.pages ?? []).flatMap((p) => p.items)

  if (feed.isLoading) {
    return <div className="space-y-2" aria-busy="true">{[0, 1, 2].map((i) => <Skeleton key={i} variant="block" className="h-10 w-full" />)}</div>
  }
  if (items.length === 0) {
    return <EmptyState variant="bare" icon={Bot} title="No agent activity yet" description="When an agent creates, edits, or comments on a record, it shows here for review." />
  }
  return (
    <div className="space-y-2">
      <ul className="space-y-1">
        {items.map((it) => <ActivityRow key={it.id} wsId={wsId} item={it} onOpen={() => onOpenRecord(it)} />)}
      </ul>
      {feed.hasNextPage && (
        <div className="flex justify-center">
          <Button size="xs" variant="ghost" onClick={() => feed.fetchNextPage()} disabled={feed.isFetchingNextPage}>
            {feed.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  )
}

function ActivityRow({ wsId, item, onOpen }: { wsId: string; item: RecordActivityItem; onOpen: () => void }) {
  const revoke = useRevokeRecordEvent(wsId, item.objectType, item.recordId)
  const summary = eventSummary(item, item.objectType)
  const keys = item.kind === 'updated' ? changedKeys(item.payload) : []
  const now = Date.now()
  const onRevoke = () => revoke.mutate(item.id, {
    onSuccess: (r) => r.revoked
      ? toast.success(`Reverted ${r.reverted.join(', ') || 'the edit'}`)
      : toast.message('Nothing to revert', { description: r.reason }),
    onError: (err) => toast.error('Couldn’t revoke', { description: extractApiErrorMessage(err) }),
  })
  return (
    <li className="flex items-start gap-2 rounded-md border border-border/60 bg-card/40 px-2.5 py-2 text-sm">
      <Icon icon={Bot} size="xs" className="mt-0.5 shrink-0 text-signature" />
      <div className="min-w-0 flex-1">
        <p className="truncate">
          <span className="font-medium">{item.actor?.label ?? 'An agent'}</span>{' '}
          {summary.isComment
            ? <span className="text-muted-foreground">commented: “{summary.text}”</span>
            : <span className="text-muted-foreground">{lower(summary.text)}</span>}
        </p>
        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-code-xs text-muted-foreground">
          <span>{relativeTime(item.at, now)}</span>
          {keys.length > 0 && <span>· {keys.slice(0, 4).join(', ')}{keys.length > 4 ? ` +${keys.length - 4}` : ''}</span>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {item.kind === 'updated' && (
          <Button size="xs" variant="ghost" onClick={onRevoke} disabled={revoke.isPending} aria-label="Revoke this edit">
            <Icon icon={Undo2} size="xs" className="mr-1" /> Revoke
          </Button>
        )}
        <TooltipHint label="Open record">
          <button type="button" aria-label="Open record" onClick={onOpen}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground">
            <ExternalLink className="size-4" />
          </button>
        </TooltipHint>
      </div>
    </li>
  )
}

