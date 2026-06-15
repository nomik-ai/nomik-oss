// next-UX P1 (frame 25 / gaps/08 §3) — typed client over the WS8 notification routes.
// Backend is complete (workspaces-api modules/notifications); these five calls are the
// whole wire surface. Per-(workspace,user) under FORCE RLS: every call carries the
// X-Workspace-Id header; auth rides the httpOnly cookie (global fetchAuthed shim).
// Same-origin default — Vite dev proxies /v1/notifications → workspaces-api.

import { withAuth } from '@/shared/api/auth-headers'
import { runtimeConfig } from '@/lib/runtimeConfig'

const BASE = runtimeConfig.workspacesApiUrl

export type NotificationClass = 'approval' | 'mention' | 'threshold' | 'routine'
export type NotificationStatus = 'unread' | 'read' | 'snoozed' | 'dismissed'
export type NotificationPriority = 'low' | 'normal' | 'high' | 'critical'
export type DeliveryChannel = 'none' | 'inapp' | 'push' | 'email'

export interface NotificationRow {
  id: string
  workspaceId: string
  class: NotificationClass
  eventRef: string
  eventType: string
  title: string
  body: string | null
  priority: NotificationPriority
  needsJudgment: boolean
  status: NotificationStatus
  snoozedUntil: string | null
  createdAt: string
  readAt: string | null
}

// Mirrors the server's NotificationPrefs EXACTLY (gaps/08 risk note: the digest
// composer reads these shapes — don't invent a client-side variant).
export interface NotificationPrefs {
  workspaceId: string
  userId: string
  perClass: Partial<Record<NotificationClass, DeliveryChannel>>
  channels: DeliveryChannel[]
  quietHours: { start: string; end: string; tz: string } | null
  digestCadence: 'daily-8am' | 'off'
  updatedAt: string
}

async function unwrap<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.success) {
    throw new Error(body?.detail || body?.title || `HTTP ${res.status}`)
  }
  return body.data as T
}

export const notificationsApi = {
  list: async (workspaceId: string, opts?: { unread?: boolean }): Promise<NotificationRow[]> => {
    const qs = opts?.unread ? '?unread=1' : ''
    const res = await fetch(`${BASE}/v1/notifications${qs}`, {
      headers: withAuth({ 'X-Workspace-Id': workspaceId }),
    })
    return unwrap<{ notifications: NotificationRow[] }>(res).then((d) => d.notifications)
  },

  setStatus: async (
    workspaceId: string,
    id: string,
    action: 'read' | 'snooze' | 'dismiss',
    snoozedUntil?: string,
  ): Promise<NotificationRow> => {
    const res = await fetch(`${BASE}/v1/notifications/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: withAuth({ 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' }),
      body: JSON.stringify(snoozedUntil ? { snoozedUntil } : {}),
    })
    return unwrap<{ notification: NotificationRow }>(res).then((d) => d.notification)
  },

  getPrefs: async (workspaceId: string): Promise<NotificationPrefs> => {
    const res = await fetch(`${BASE}/v1/notifications/prefs`, {
      headers: withAuth({ 'X-Workspace-Id': workspaceId }),
    })
    return unwrap<{ prefs: NotificationPrefs }>(res).then((d) => d.prefs)
  },

  putPrefs: async (
    workspaceId: string,
    prefs: Pick<NotificationPrefs, 'perClass' | 'channels' | 'quietHours' | 'digestCadence'>,
  ): Promise<NotificationPrefs> => {
    const res = await fetch(`${BASE}/v1/notifications/prefs`, {
      method: 'PUT',
      headers: withAuth({ 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' }),
      body: JSON.stringify(prefs),
    })
    return unwrap<{ prefs: NotificationPrefs }>(res).then((d) => d.prefs)
  },

  runDigest: async (workspaceId: string): Promise<{ posted?: boolean; items?: number }> => {
    const res = await fetch(`${BASE}/v1/digests/run`, {
      method: 'POST',
      headers: withAuth({ 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    })
    return unwrap(res)
  },

  // Resolve an approval from a notification via its single-use action token. Used by
  // the push deep-link handler (the SW can't safely POST cross-origin) — X-Workspace-Id
  // is the notification's workspace (NOT the active one), so it's passed explicitly.
  act: async (
    workspaceId: string,
    token: string,
    action: 'approve' | 'deny',
  ): Promise<{ resolved: boolean; status: string | null; decision: string }> => {
    const res = await fetch(`${BASE}/v1/notifications/act`, {
      method: 'POST',
      headers: withAuth({ 'X-Workspace-Id': workspaceId, 'Content-Type': 'application/json' }),
      body: JSON.stringify({ token, action }),
    })
    return unwrap(res)
  },
}
