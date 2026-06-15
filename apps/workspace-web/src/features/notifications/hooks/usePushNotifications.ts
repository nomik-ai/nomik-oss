// NOTIFICATION-ENGINE — drives the browser's push subscription lifecycle for the
// current device: read the server VAPID config, request permission, subscribe via
// PushManager, register the subscription with accounts-api, and unsubscribe. The SW
// itself is registered by SwUpdateBanner (virtual:pwa-register) — we only attach a
// push subscription to whatever registration exists. In dev the SW is disabled, so
// there's no registration and the hook reports `unsupported` rather than hanging.

import { useCallback, useEffect, useState } from 'react'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { pushApi } from '../api/pushApi'

export type PushState =
  | 'loading'
  | 'unsupported'   // no SW/PushManager, or no SW registration (e.g. dev)
  | 'unconfigured'  // server has no VAPID keys → push disabled fleet-wide
  | 'denied'        // the user blocked notifications
  | 'prompt'        // supported + permitted-able, not yet subscribed
  | 'subscribed'
  | 'working'

// VAPID public key (base64url) → the BufferSource PushManager.subscribe() wants.
// Built over an explicit ArrayBuffer so the type is Uint8Array<ArrayBuffer>
// (assignable to applicationServerKey: BufferSource under TS 5.7's generic typing).
function urlBase64ToUint8Array(base64: string): BufferSource {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64)
  const buffer = new ArrayBuffer(raw.length)
  const out = new Uint8Array(buffer)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

const supported = (): boolean =>
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window

// This hook is instantiated independently by every push surface (the bell's
// enable CTA, the floating first-run prompt, the prefs device toggle). Enabling
// on one would leave the others stale, so a successful subscribe/unsubscribe
// broadcasts this event and every live instance re-reads its state.
const PUSH_CHANGED = 'nomik:push-changed'

// The SW registers ASYNCHRONOUSLY (SwUpdateBanner → virtual:pwa-register) after page
// load, so a bare getRegistration() on mount RACES it and wrongly reports "unsupported"
// on first load — the prompt then never appears. Take the fast path if a registration
// already exists; otherwise wait (bounded) for serviceWorker.ready, which resolves once
// a SW is active. In dev (devOptions.enabled=false) no SW ever registers, so the timeout
// returns undefined → genuinely unsupported.
async function registrationWhenReady(): Promise<ServiceWorkerRegistration | undefined> {
  const existing = await navigator.serviceWorker.getRegistration()
  if (existing) return existing
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4000)),
  ])
}

export function usePushNotifications() {
  const [state, setState] = useState<PushState>('loading')
  // push-config requires an authenticated session. This hook is mounted at the
  // App root (alongside AuthProvider), so the FIRST refresh() races session
  // restoration: config() 401s → 'unconfigured', and without this dep the check
  // would never re-run, so the prompt never appears once you ARE signed in.
  // Re-evaluating when auth flips true is the fix.
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  const refresh = useCallback(async () => {
    if (!supported()) { setState('unsupported'); return }
    // push-config is identity-scoped — probing it signed out is a guaranteed 401
    // (and a 422 on the shim's refresh retry) on every public page (login, reset-
    // password, …). Read auth live from the store; the effect below re-runs the
    // instant `isAuthenticated` flips true, so the prompt still appears post-login.
    if (!useAuthStore.getState().isAuthenticated) { setState('unconfigured'); return }
    let cfg
    try { cfg = await pushApi.config() } catch { setState('unconfigured'); return }
    if (!cfg.enabled || !cfg.vapidPublicKey) { setState('unconfigured'); return }
    if (Notification.permission === 'denied') { setState('denied'); return }
    const reg = await registrationWhenReady()
    if (!reg) { setState('unsupported'); return } // no SW (dev: devOptions.enabled=false)
    const sub = await reg.pushManager.getSubscription()
    setState(sub ? 'subscribed' : 'prompt')
  }, [])

  // Re-check on mount AND whenever auth becomes available (login / session
  // restore), so the state reflects the live session rather than the pre-auth
  // 401 it would otherwise be stuck on.
  useEffect(() => { void refresh() }, [refresh, isAuthenticated])

  // Keep every push surface in sync — when one instance subscribes/unsubscribes,
  // the others re-read so the CTA, floating prompt, and device list all agree.
  useEffect(() => {
    const onChange = () => { void refresh() }
    window.addEventListener(PUSH_CHANGED, onChange)
    return () => window.removeEventListener(PUSH_CHANGED, onChange)
  }, [refresh])

  const subscribe = useCallback(async (): Promise<void> => {
    if (!supported()) return
    setState('working')
    try {
      const cfg = await pushApi.config()
      if (!cfg.enabled || !cfg.vapidPublicKey) { setState('unconfigured'); return }
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') { setState(perm === 'denied' ? 'denied' : 'prompt'); return }
      const reg = await registrationWhenReady()
      if (!reg) { setState('unsupported'); return }
      let sub = await reg.pushManager.getSubscription()
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey),
        })
      }
      const json = sub.toJSON()
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error('subscription is missing keys')
      }
      await pushApi.register(
        { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } },
        navigator.userAgent.slice(0, 80),
      )
      setState('subscribed')
      window.dispatchEvent(new Event(PUSH_CHANGED))
    } catch (err) {
      // Leave the user able to retry; surface the error to the caller for a toast.
      await refresh()
      throw err
    }
  }, [refresh])

  const unsubscribe = useCallback(async (): Promise<void> => {
    setState('working')
    try {
      const reg = await navigator.serviceWorker.getRegistration()
      const sub = reg ? await reg.pushManager.getSubscription() : null
      if (sub) {
        const endpoint = sub.endpoint
        await sub.unsubscribe().catch(() => undefined)
        await pushApi.unsubscribe(endpoint).catch(() => undefined)
      }
      setState('prompt')
      window.dispatchEvent(new Event(PUSH_CHANGED))
    } catch {
      await refresh()
    }
  }, [refresh])

  return { state, subscribe, unsubscribe, refresh }
}
