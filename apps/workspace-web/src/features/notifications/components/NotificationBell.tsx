import { useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import {
  AtSign, Bell, BellOff, BellRing, Check, ChevronLeft, Clock, Gauge, Info, RefreshCw, Send, Settings2, ShieldCheck, X,
} from 'lucide-react'
import { Button, EmptyState, Icon, LoadingState, Popover, PopoverContent, PopoverTrigger, TooltipHint, cn } from '@nomik/ui'
import { toast } from 'sonner'
import { timeAgo } from '@/shared/lib/time'
import { useFormatters } from '@/shared/intl'
import {
  useNotificationAction, useNotificationInbox, useRunDigest,
} from '../hooks/useNotifications'
import { usePushNotifications } from '../hooks/usePushNotifications'
import type { NotificationClass, NotificationRow } from '../api/notificationsApi'
import { NotificationPrefsView } from './NotificationPrefsView'

// next-UX P1 (frame 25 / gaps/08 §3) — the topbar bell: badge ← unread count for the
// ACTIVE workspace (per-(workspace,user) under FORCE RLS — never aggregated across
// workspaces), popover ← the inbox panel (filter by class · read/snooze/dismiss) with
// the prefs view (classes · quiet hours · digest) one flip away. Backend = WS8, complete.

const CLASS_META: Record<NotificationClass, { label: string; icon: typeof Bell }> = {
  approval: { label: 'approvals', icon: ShieldCheck },
  mention: { label: 'mentions', icon: AtSign },
  threshold: { label: 'thresholds', icon: Gauge },
  routine: { label: 'routine', icon: Info },
}

const SNOOZE_MS = 4 * 60 * 60 * 1000 // one snooze size for v1: +4h

// render.ts uses `body` for structured meta (e.g. {"channelId": "..."}) on some
// classes and plain prose on others — show prose, act on meta, never print JSON.
function parseBody(body: string | null): { text: string | null; channelId?: string; deepLink?: string } {
  if (!body) return { text: null }
  try {
    const parsed = JSON.parse(body) as { channelId?: string; deepLink?: string }
    return typeof parsed === 'object' && parsed !== null
      ? { text: null, channelId: parsed.channelId, deepLink: parsed.deepLink }
      : { text: body }
  } catch {
    return { text: body }
  }
}

function NotificationItem({ row, onNavigate, onNavigatePath }: { row: NotificationRow; onNavigate: (channelId: string) => void; onNavigatePath: (path: string) => void }) {
  const fmt = useFormatters()
  const act = useNotificationAction()
  const meta = useMemo(() => parseBody(row.body), [row.body])
  const unread = row.status === 'unread'
  const ClassIcon = CLASS_META[row.class].icon

  const open = () => {
    if (unread) act.mutate({ id: row.id, action: 'read' })
    // mention.received → channelId (open the channel); agent.notice → deepLink (open the
    // path the notify_operator tool / workflow `notify` step chose).
    if (meta.channelId) onNavigate(meta.channelId)
    else if (meta.deepLink) onNavigatePath(meta.deepLink)
  }

  return (
    <div
      className={cn(
        'group flex items-start gap-2.5 rounded-md px-2.5 py-2 transition-colors hover:bg-accent/60',
        // Priority accent — never color-alone: high/critical also render the priority word.
        (row.priority === 'high' || row.priority === 'critical') && 'border-l-2 border-warning pl-2',
      )}
    >
      <button type="button" onClick={open} className="flex min-w-0 flex-1 items-start gap-2.5 text-left">
        <Icon
          icon={ClassIcon}
          size="sm"
          className={cn('mt-0.5 shrink-0', unread ? 'text-primary' : 'text-muted-foreground')}
        />
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate text-sm', unread ? 'font-medium' : 'text-muted-foreground')}>
            {row.title}
          </span>
          {meta.text && <span className="mt-0.5 block truncate text-code-xs text-muted-foreground">{meta.text}</span>}
          <span className="mt-0.5 block text-code-xs text-muted-foreground">
            {timeAgo(row.createdAt, fmt.ctx)}
            {(row.priority === 'high' || row.priority === 'critical') && ` · ${row.priority}`}
            {row.status === 'snoozed' && row.snoozedUntil && ` · snoozed until ${fmt.instant(row.snoozedUntil, { hour: '2-digit', minute: '2-digit' })}`}
          </span>
        </span>
      </button>
      {/* Row actions — visible on hover/focus; persist + reconcile within one poll. */}
      <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        {unread && (
          <TooltipHint label="Mark read">
            <Button variant="ghost" size="icon-xs" aria-label="Mark read" onClick={() => act.mutate({ id: row.id, action: 'read' })}>
              <Icon icon={Check} size="xs" />
            </Button>
          </TooltipHint>
        )}
        {row.status !== 'dismissed' && (
          <>
            <TooltipHint label="Snooze 4h">
              <Button
                variant="ghost" size="icon-xs" aria-label="Snooze 4h"
                onClick={() => act.mutate({ id: row.id, action: 'snooze', snoozedUntil: new Date(Date.now() + SNOOZE_MS).toISOString() })}
              >
                <Icon icon={Clock} size="xs" />
              </Button>
            </TooltipHint>
            <TooltipHint label="Dismiss">
              <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={() => act.mutate({ id: row.id, action: 'dismiss' })}>
                <Icon icon={X} size="xs" />
              </Button>
            </TooltipHint>
          </>
        )}
      </span>
    </div>
  )
}

// Push status + enable action, in the notification center itself. Three live faces,
// all driven by the real browser permission state:
//   • 'prompt'  → primary notice + Enable (fires the native permission request)
//   • 'denied'  → warning notice with the un-block steps + Recheck. NOTE: once a site
//                 is denied, NO JS can re-prompt (requestPermission() resolves to
//                 'denied' silently) — the only fix is the browser's site settings, so
//                 we guide there + offer Recheck (re-reads permission, no reload).
//   • 'working' → Enable shows a pending label.
// Silent when subscribed / unsupported / unconfigured — no nag, no dead control.
function PushStatusNotice() {
  const { state, subscribe, refresh } = usePushNotifications()
  if (state === 'loading' || state === 'subscribed' || state === 'unsupported' || state === 'unconfigured') {
    return null
  }

  if (state === 'denied') {
    const recheck = () => {
      void refresh().then(() => {
        if (Notification.permission === 'denied') {
          toast.message('Still blocked', {
            description: 'Set Notifications to Allow in your browser’s site settings, then recheck.',
          })
        }
      })
    }
    return (
      <div className="space-y-2 border-b border-warning-border bg-warning-tint px-3 py-2.5">
        <div className="flex items-start gap-2.5">
          <Icon icon={BellOff} size="sm" className="mt-0.5 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-warning-ink">Notifications are blocked</p>
            <p className="mt-0.5 text-code-xs text-warning-ink/80">
              Your browser blocked this site. Open its settings — the icon left of the address
              bar — set <span className="font-medium">Notifications → Allow</span>, then recheck.
            </p>
          </div>
        </div>
        <div className="flex justify-end">
          <Button size="sm" variant="outline" onClick={recheck}>
            <Icon icon={RefreshCw} size="xs" className="mr-1.5" />
            Recheck
          </Button>
        </div>
      </div>
    )
  }

  const busy = state === 'working'
  const enable = () => {
    void subscribe()
      .then(() => toast.success('Notifications on for this device'))
      .catch((e) => toast.error('Could not enable notifications', { description: (e as Error).message }))
  }

  return (
    <div className="flex items-center gap-2.5 border-b bg-primary/5 px-3 py-2.5">
      <Icon icon={BellRing} size="sm" className="shrink-0 text-primary" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">Turn on notifications</span>
        <span className="block text-code-xs text-muted-foreground">
          Get approvals + mentions even when Nomik is closed.
        </span>
      </span>
      <Button size="sm" variant="default" disabled={busy} onClick={enable}>
        {busy ? 'Enabling…' : 'Enable'}
      </Button>
    </div>
  )
}

export function NotificationBell() {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const { rows, unread, isLoading } = useNotificationInbox()
  const digest = useRunDigest()
  const [view, setView] = useState<'inbox' | 'prefs'>('inbox')
  const [filter, setFilter] = useState<NotificationClass | 'all'>('all')

  // needs_judgment + priority lead; inside each band, newest first (gaps/08:
  // "surface them rather than a flat time list"). Dismissed rows leave the panel.
  const visible = useMemo(() => {
    const rank = (r: NotificationRow) =>
      (r.needsJudgment ? 0 : 2) + (r.priority === 'critical' ? -1 : r.priority === 'high' ? 0 : 1)
    return rows
      .filter((r) => r.status !== 'dismissed')
      .filter((r) => filter === 'all' || r.class === filter)
      .sort((a, b) => rank(a) - rank(b) || b.createdAt.localeCompare(a.createdAt))
  }, [rows, filter])

  return (
    <Popover onOpenChange={(open) => { if (!open) setView('inbox') }}>
      <TooltipHint label="Notifications">
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon-sm" data-testid="bell" className="relative" aria-label={`Notifications${unread ? ` — ${unread} unread` : ''}`}>
            <Icon icon={Bell} size="sm" />
            {unread > 0 && (
              <span
                aria-hidden="true"
                className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-label-xs font-semibold text-primary-foreground"
              >
                {unread > 99 ? '99+' : unread}
              </span>
            )}
          </Button>
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent align="end" className="w-96 p-0">
        {view === 'prefs' ? (
          <div className="p-3">
            <div className="mb-2 flex items-center gap-2">
              <TooltipHint label="Back to inbox">
                <Button variant="ghost" size="icon-xs" aria-label="Back to inbox" onClick={() => setView('inbox')}>
                  <Icon icon={ChevronLeft} size="xs" />
                </Button>
              </TooltipHint>
              <span className="text-sm font-semibold">Notification preferences</span>
            </div>
            <NotificationPrefsView />
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 border-b px-3 py-2.5">
              <span className="text-sm font-semibold">Notifications</span>
              {unread > 0 && <span className="text-code-xs text-muted-foreground">{unread} unread</span>}
              <span className="flex-1" />
              <TooltipHint label="Preferences">
                <Button variant="ghost" size="icon-xs" aria-label="Preferences" onClick={() => setView('prefs')}>
                  <Icon icon={Settings2} size="xs" />
                </Button>
              </TooltipHint>
            </div>

            {/* Push status + enable, right where the notifications live — only shown
                when actionable (not yet on / blocked); silent once subscribed. */}
            <PushStatusNotice />

            {/* Class filter — evenly-distributed underline tabs (R6.27). flex-1 +
                text-label-xs makes all five share the panel width and fit without
                wrapping or overlapping (the old gap-1 pills overflowed w-96). */}
            <div className="flex items-stretch border-b px-1" role="tablist" aria-label="Filter by type">
              {(['all', 'approval', 'mention', 'threshold', 'routine'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={filter === k}
                  onClick={() => setFilter(k)}
                  className={cn(
                    'relative flex-1 whitespace-nowrap px-1 py-2 text-center text-label-xs capitalize transition-colors',
                    filter === k ? 'font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {k === 'all' ? 'All' : CLASS_META[k].label}
                  {filter === k && (
                    <span aria-hidden className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-primary" />
                  )}
                </button>
              ))}
            </div>

            <div role="list" aria-label="Notifications" className="max-h-96 overflow-y-auto p-1.5">
              {isLoading ? (
                <LoadingState label="Loading notifications…" block />
              ) : visible.length === 0 ? (
                <EmptyState
                  variant="bare"
                  icon={Bell}
                  title={filter === 'all' ? 'Nothing needs your attention.' : `No ${CLASS_META[filter as NotificationClass].label}.`}
                />
              ) : (
                visible.map((r) => (
                  <NotificationItem key={r.id} row={r} onNavigate={(channelId) => navigate(`/workspaces/${wsId}/c/${channelId}`)} onNavigatePath={(path) => navigate(path)} />
                ))
              )}
            </div>

            <div className="flex items-center justify-between border-t px-3 py-2">
              <Button variant="ghost" size="sm" onClick={() => setView('prefs')}>
                <Icon icon={Settings2} size="xs" className="mr-1" />
                Settings
              </Button>
              <Button
                variant="ghost" size="sm" disabled={digest.isPending}
                onClick={() => digest.mutate(undefined, {
                  onSuccess: () => toast.success('Digest sent to your chat'),
                  onError: (e) => toast.error('Digest failed', { description: (e as Error).message }),
                })}
              >
                <Icon icon={Send} size="xs" className="mr-1" />
                {digest.isPending ? 'Sending…' : 'Send digest now'}
              </Button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
