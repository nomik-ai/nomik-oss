import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type Approval, type AgentSummary } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { withAuth } from '@/shared/api/auth-headers'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { runtimeConfig } from '../../../lib/runtimeConfig'
import { NOTIFICATIONS_LIVE_EVENT } from '@/features/notifications/hooks/useServiceWorkerNotificationSync'
import type { BoardState } from './useBoard'

interface UseOperatorNotificationsArgs {
  agents: AgentSummary[]
  board: BoardState
  selectedChannelId: string
  onOpenChannel: (channelId: string) => void
}

// Mirrors the wire shape of workspaces-api GET /v1/notifications. Kept narrow
// (only the fields the toast/dock needs) so the response schema can grow without
// rippling through every consumer.
interface InboxEntry {
  id: string
  workspaceId: string
  class: 'approval' | 'mention' | 'threshold' | 'routine'
  eventRef: string
  title: string
  body: string | null
  priority: 'low' | 'normal' | 'high' | 'critical'
  status: 'unread' | 'read' | 'snoozed' | 'dismissed'
  createdAt: string
}

export interface OperatorNotifications {
  pendingApprovalCount: number
  pendingApprovals: Approval[]
  // The persisted-inbox unread count from workspaces-api GET /v1/notifications.
  // Surfaces a bell-badge in a future commit; today the hook just exposes it so
  // the consumer can opt in without another fetch.
  inboxUnread: number
}

const INBOX_POLL_MS = 30_000
// Same-origin default — Vite dev proxies /v1/notifications → workspaces-api
// (see vite.config.ts); in prod the reverse-proxy mounts it on the same host.
// VITE_WORKSPACES_API_URL stays as the cross-origin deployment escape hatch.
const WORKSPACES_API_URL = runtimeConfig.workspacesApiUrl
// WS8 §131 — `useOperatorNotifications` is rewired to the persisted inbox API
// (workspaces-api /v1/notifications); the client-side board-derived toast paths
// are gone (no `knownAgentIds` diff, no `toastedMentions` from `board.mentions`).
// Cross-channel toasts are now BACKEND-DRIVEN — when a new `class='mention'`
// inbox entry appears for a channel the operator isn't viewing, it toasts.
// `pendingApprovals` from `board.approvals` stays — the inline ApprovalDock is
// preserved unchanged per the spec's locked-decision list. The hook is a no-op
// for inbox features when no active workspaceId is resolvable (no SSO handoff,
// no picker selection) — it soft-returns the approval count only.

async function fetchInbox(workspaceId: string): Promise<InboxEntry[]> {
  const res = await fetch(`${WORKSPACES_API_URL}/v1/notifications?unread=1`, {
    headers: withAuth({ 'X-Workspace-Id': workspaceId }),
  })
  if (!res.ok) return []
  const body = (await res.json().catch(() => null)) as { data?: { notifications?: InboxEntry[] } } | null
  return body?.data?.notifications ?? []
}

export function useOperatorNotifications({
  agents,
  board,
  selectedChannelId,
  onOpenChannel,
}: UseOperatorNotificationsArgs): OperatorNotifications {
  // pendingApprovals from board — the ApprovalDock relies on this, preserved
  // per WS8 spec §131 ("The inline-first behavior + ApprovalDock are preserved
  // unchanged"). The notifications backend doesn't replace the approvals KV;
  // it sits alongside it as the persistent cross-tab inbox.
  const pendingApprovals = useMemo(
    () =>
      // β2c — canonical Approval drops the legacy "intended approver" filter;
      // any workspace member with `approval.resolve` capability can resolve
      // any pending approval, so the operator's pending count is just
      // status=pending.
      board.approvals
        .filter((a) => a.status === 'pending')
        .sort((x, y) => x.createdAt.localeCompare(y.createdAt)),
    [board.approvals]
  )
  const pendingApprovalCount = pendingApprovals.length

  // Persisted inbox, polled every 30s. New mention-class entries toast UNLESS
  // the operator is already viewing that channel (the wire body carries
  // `{"channelId": "..."}` when the producer knows the source channel — see
  // render.ts mention.received). Dedupe by id across polls.
  const [inbox, setInbox] = useState<InboxEntry[]>([])
  const toastedIds = useRef<Set<string>>(new Set())
  const seededOnce = useRef(false)
  // Mirror selectedChannelId + onOpenChannel in refs so the polling closure
  // reads the LIVE value without re-creating the interval on every channel
  // switch / parent re-render. Per `feedback-no-stash` and the previous
  // workaround, this is the idiomatic "stable closure" pattern in React 19;
  // listing onOpenChannel in deps directly would re-arm the interval on
  // every render (the parent doesn't useCallback-wrap it).
  const selectedChannelIdRef = useRef(selectedChannelId)
  useEffect(() => { selectedChannelIdRef.current = selectedChannelId }, [selectedChannelId])
  const onOpenChannelRef = useRef(onOpenChannel)
  useEffect(() => { onOpenChannelRef.current = onOpenChannel }, [onOpenChannel])

  // Re-render (and re-arm the polling interval) when the active workspace
  // changes — SSO handoff seeds it, navigating to a different /workspaces/:wsId
  // rewrites it. Without this the effect would capture the value at mount and
  // miss late writes.
  const activeWorkspaceId = useActiveWorkspaceId()

  useEffect(() => {
    let cancelled = false
    const workspaceId = activeWorkspaceId ?? undefined
    if (!workspaceId) return // soft no-op; SSO handoff or picker hasn't selected one yet
    const parseBody = (body: string | null): { channelId?: string; deepLink?: string } => {
      if (!body) return {}
      try { return JSON.parse(body) as { channelId?: string; deepLink?: string } } catch { return {} }
    }
    const pull = async (): Promise<void> => {
      const entries = await fetchInbox(workspaceId)
      if (cancelled) return
      setInbox(entries)
      // Seed `toastedIds` on the first poll so existing unread entries don't
      // re-toast on page load (they're surfaced in the bell/inbox; only NEW
      // arrivals trigger a cross-channel toast).
      if (!seededOnce.current) {
        for (const e of entries) toastedIds.current.add(e.id)
        seededOnce.current = true
        return
      }
      for (const e of entries) {
        if (toastedIds.current.has(e.id)) continue
        toastedIds.current.add(e.id)
        if (e.class !== 'mention') continue
        // Skip the cross-channel toast when the operator is ALREADY viewing
        // the source channel — they'll see it inline (legacy behavior, now
        // backend-sourced via render.ts's mention.received body channelId).
        const meta = parseBody(e.body)
        if (meta.channelId && meta.channelId === selectedChannelIdRef.current) continue
        toast(e.title, {
          // Body is the structured meta JSON, not the message excerpt — don't surface it.
          // mention.received → channelId (open the channel); agent.notice → deepLink (open
          // the path the notify_operator tool / workflow `notify` step chose).
          action: meta.channelId
            ? { label: 'Open', onClick: () => onOpenChannelRef.current(meta.channelId!) }
            : meta.deepLink
              ? { label: 'Open', onClick: () => { if (meta.deepLink) window.location.assign(meta.deepLink) } }
              : undefined,
        })
      }
    }
    // Workspace switch: clear the previous tenant's state so stale ids never
    // leak (toast IDs against the new workspace's existing entries, inbox
    // count reflects only the new workspace's unread).
    seededOnce.current = false
    toastedIds.current.clear()
    setInbox([])
    void pull()
    const t = setInterval(() => void pull(), INBOX_POLL_MS)
    // Live signal — the SSE stream / SW push fire NOTIFICATIONS_LIVE_EVENT on every
    // new notification, so a cross-channel mention toasts INSTANTLY instead of waiting
    // up to INBOX_POLL_MS. The poll stays as the disconnected-window safety net.
    const onLive = () => void pull()
    window.addEventListener(NOTIFICATIONS_LIVE_EVENT, onLive)
    return () => {
      cancelled = true
      clearInterval(t)
      window.removeEventListener(NOTIFICATIONS_LIVE_EVENT, onLive)
    }
    // selectedChannelId + onOpenChannel are consumed via refs (above), so the
    // polling interval is re-armed only on workspace switch — no churn on
    // every channel switch or parent re-render.
  }, [activeWorkspaceId])

  // Surface unread inbox count so the consumer can show a bell badge. Excludes
  // approvals (which the dock owns) to avoid double-counting.
  const inboxUnread = useMemo(
    () => inbox.filter((e) => e.status === 'unread' && e.class !== 'approval').length,
    [inbox]
  )

  // Inputs intentionally read but used only for the legacy paths that the
  // backend-driven inbox replaces. Kept on the signature so the consumer
  // contract doesn't change.
  void agents
  void onOpenChannel
  void selectedChannelId

  return { pendingApprovalCount, pendingApprovals, inboxUnread }
}
