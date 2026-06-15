// next-UX P1 (frame 25) — react-query state for the bell + inbox + prefs.
// One 30s-polled inbox query per workspace drives BOTH the badge and the panel
// (the chat layout's useOperatorNotifications keeps its own poll for toasts —
// different consumer, different lifecycle; the endpoint is cheap and per-user).

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'react-router'
import {
  notificationsApi,
  type NotificationPrefs,
  type NotificationRow,
} from '../api/notificationsApi'

// Liveness now comes from the SSE stream (useNotificationStream) + the SW push
// postMessage; this poll is only the disconnected-window safety net, so it's slow.
const POLL_MS = 90_000

const inboxKey = (wsId: string) => ['notifications-inbox', wsId] as const
const prefsKey = (wsId: string) => ['notifications-prefs', wsId] as const

export function useNotificationInbox() {
  const { wsId = '' } = useParams()
  const query = useQuery({
    enabled: !!wsId,
    queryKey: inboxKey(wsId),
    queryFn: () => notificationsApi.list(wsId),
    refetchInterval: POLL_MS,
  })
  const rows = query.data ?? []
  return {
    ...query,
    rows,
    unread: rows.filter((r) => r.status === 'unread').length,
  }
}

// read / snooze / dismiss — optimistic so the row reacts instantly; the poll
// reconciles within one cycle (the gaps/08 acceptance bound).
export function useNotificationAction() {
  const { wsId = '' } = useParams()
  const qc = useQueryClient()
  return useMutation({
    meta: { silentError: true },
    mutationFn: ({ id, action, snoozedUntil }: { id: string; action: 'read' | 'snooze' | 'dismiss'; snoozedUntil?: string }) =>
      notificationsApi.setStatus(wsId, id, action, snoozedUntil),
    onMutate: async ({ id, action }) => {
      await qc.cancelQueries({ queryKey: inboxKey(wsId) })
      const previous = qc.getQueryData<NotificationRow[]>(inboxKey(wsId))
      qc.setQueryData<NotificationRow[]>(inboxKey(wsId), (rows) =>
        (rows ?? []).map((r) =>
          r.id === id
            ? { ...r, status: action === 'read' ? 'read' : action === 'snooze' ? 'snoozed' : 'dismissed' }
            : r,
        ),
      )
      return { previous }
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(inboxKey(wsId), ctx.previous)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: inboxKey(wsId) }),
  })
}

export function useNotificationPrefs() {
  const { wsId = '' } = useParams()
  return useQuery({
    enabled: !!wsId,
    queryKey: prefsKey(wsId),
    queryFn: () => notificationsApi.getPrefs(wsId),
  })
}

export function useSavePrefs() {
  const { wsId = '' } = useParams()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (prefs: Pick<NotificationPrefs, 'perClass' | 'channels' | 'quietHours' | 'digestCadence'>) =>
      notificationsApi.putPrefs(wsId, prefs),
    onSuccess: (saved) => qc.setQueryData(prefsKey(wsId), saved),
  })
}

export function useRunDigest() {
  const { wsId = '' } = useParams()
  return useMutation({ mutationFn: () => notificationsApi.runDigest(wsId) })
}
