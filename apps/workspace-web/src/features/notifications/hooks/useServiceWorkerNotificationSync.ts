// NOTIFICATION-ENGINE §8 — live in-app inbox. Two push-to-FE paths converge here:
//   • the SSE stream (every user, open tab) and the SW postMessage (push-subscribed)
//     both fire `signalLive`, which invalidates the react-query notification keys
//     (bell badge + inbox panel) AND dispatches a window event so the toast consumer
//     (useOperatorNotifications, which polls on its own interval) goes live too.
//   • the push deep-link Approve/Deny lands as `?notif_act=…` and is resolved here.
// The 90s inbox poll is now only the disconnected-window safety net.

import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { runtimeConfig } from '@/lib/runtimeConfig'
import { withAuth } from '@/shared/api/auth-headers'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { notificationsApi } from '../api/notificationsApi'

// Window event the toast consumer (useOperatorNotifications) listens to so a live
// ping makes cross-channel mention toasts instant instead of waiting on its poll.
export const NOTIFICATIONS_LIVE_EVENT = 'nomik:notifications-live'

// CAPTURE the URL search AT MODULE LOAD — before React mounts and the root-route
// redirect (`/` → `/workspaces/:id/c/global`, a `<Navigate replace>` that drops the
// query string) runs in its effect. If the deep-link resolver read window.location
// live, the notif_act params would already be gone. Module eval happens before any
// render/effect, so this snapshot still has them.
const INITIAL_SEARCH = typeof window !== 'undefined' ? window.location.search : ''

function signalLive(qc: QueryClient): void {
  void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('notification') })
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NOTIFICATIONS_LIVE_EVENT))
}

// Push-receipt path — the SW postMessages every open tab when a push lands.
export function useServiceWorkerNotificationSync(): void {
  const qc = useQueryClient()
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | null
      if (!data || data.type !== 'nomik-notification') return
      signalLive(qc)
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [qc])
}

// Live stream path — SSE-over-fetch to workspaces-api (fetch, not EventSource, so the
// X-Workspace-Id auth chain works). Re-subscribes on workspace switch. Reconnect:
// exponential backoff (3s→60s) on transient/5xx/network; GIVE UP on an unrecoverable
// 403 (non-member / non-human) / 404 (route absent) / 501 (deployment has no live hub)
// and fall back to the poll — never a fixed 3s storm against a permanent failure.
export function useNotificationStream(): void {
  const qc = useQueryClient()
  const wsId = useActiveWorkspaceId()
  useEffect(() => {
    if (!wsId || typeof window === 'undefined' || typeof ReadableStream === 'undefined') return
    const ctrl = new AbortController()
    let stopped = false
    let delay = 3000
    const MAX_DELAY = 60_000
    const run = async () => {
      while (!stopped) {
        try {
          const res = await fetch(`${runtimeConfig.workspacesApiUrl}/v1/notifications/stream`, {
            headers: withAuth({ Accept: 'text/event-stream' }),
            signal: ctrl.signal,
          })
          // Terminal (don't reconnect, fall back to the poll): 403 non-member/non-human,
          // 404 route absent, 501 no live hub, 429 too many open streams for this user.
          if (res.status === 403 || res.status === 404 || res.status === 501 || res.status === 429) return
          if (!res.ok || !res.body) throw new Error(`stream ${res.status}`)
          delay = 3000 // connected — reset backoff
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          while (!stopped) {
            const { value, done } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            const frames = buf.split('\n\n')
            buf = frames.pop() ?? '' // keep the incomplete tail
            for (const f of frames) if (f.includes('data:')) signalLive(qc)
          }
        } catch {
          if (stopped || ctrl.signal.aborted) return
        }
        if (stopped) return
        await new Promise((r) => setTimeout(r, delay))
        delay = Math.min(delay * 2, MAX_DELAY) // back off on repeated failure
      }
    }
    void run()
    return () => { stopped = true; ctrl.abort() }
  }, [wsId, qc])
}

// Push deep-link resolver — the notification's Approve/Deny opens the app with
// `?notif_act=<token>&notif_action=<approve|deny>&notif_ws=<wsId>`; resolve it via the
// real API client (the SW can't safely POST cross-origin), strip the params, toast.
export function useNotificationActionFromUrl(): void {
  const handled = useRef(false)
  useEffect(() => {
    if (handled.current || typeof window === 'undefined') return
    // Read from the module-load snapshot (the live URL may already be redirect-stripped).
    const p = new URLSearchParams(INITIAL_SEARCH)
    const token = p.get('notif_act')
    const action = p.get('notif_action')
    const ws = p.get('notif_ws')
    if (!token || !ws) return
    if (action !== 'approve' && action !== 'deny') return
    handled.current = true
    // Belt-and-suspenders: scrub the params off the LIVE url too (if the redirect
    // didn't already), so a manual refresh can't re-trigger. The token is single-use.
    try {
      const live = new URL(window.location.href)
      for (const k of ['notif_act', 'notif_action', 'notif_ws']) live.searchParams.delete(k)
      window.history.replaceState({}, '', live.pathname + live.search + live.hash)
    } catch { /* non-fatal */ }
    void notificationsApi
      .act(ws, token, action)
      .then((r) => toast.success(r.resolved ? `Request ${action === 'approve' ? 'approved' : 'denied'}` : 'Already resolved'))
      .catch((e) => toast.error('Could not resolve from the notification', { description: (e as Error).message }))
  }, [])
}

// Null-rendering mount point — drop one <NotificationSync /> inside the query provider
// (App.tsx) to activate the live-refresh paths + the deep-link resolver app-wide.
export function NotificationSync(): null {
  useServiceWorkerNotificationSync()
  useNotificationStream()
  useNotificationActionFromUrl()
  return null
}
