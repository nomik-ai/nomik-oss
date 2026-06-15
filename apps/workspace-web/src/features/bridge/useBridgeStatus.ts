import { useCallback, useEffect, useRef, useState } from 'react'

// Detects + reads the Nomik Bridge browser extension from the web app (BROWSER-EXTENSION-RELAY §14).
// The extension's bridge content script runs on this origin, announces itself, and relays our requests
// to its background worker over window.postMessage — so we learn "installed?" + its live state, AND can
// approve a pairing IN-APP (no need to open the extension popup) without hardcoding the extension id.

const KEY = '__nomikBridge'

export type BridgeState = 'signed_out' | 'connecting' | 'idle' | 'pairing' | 'active'

export interface BridgePending {
  pairingCode: string
  agent: { id: string; name: string }
  allowlist: string[]
}

interface BridgeSnapshot {
  state?: BridgeState
  pending?: BridgePending
  active?: { agent: string; allowlist: string[] }
}

export interface BridgeStatus {
  installed: boolean
  state?: BridgeState
  /** A pairing request awaiting the user's Allow/Deny — render the in-app consent card from this. */
  pending?: BridgePending
  active?: { agent: string; allowlist: string[] }
  /** Approve / decline the pending pairing in-app (relayed to the extension's background worker). */
  accept: (pairingCode: string) => void
  reject: (pairingCode: string) => void
}

interface ResponseEnvelope {
  kind: 'present' | 'response'
  id?: number
  response?: BridgeSnapshot
}

export function useBridgeStatus(): BridgeStatus {
  const [installed, setInstalled] = useState(false)
  const [snap, setSnap] = useState<BridgeSnapshot>({})
  const idRef = useRef(0)
  const pending = useRef(new Map<number, (r: BridgeSnapshot | null) => void>())
  const autoAuthTried = useRef(false)

  // Post a request to the extension's content script; resolve with its snapshot reply (or null on no
  // extension, after a short timeout).
  const request = useCallback((type: string, extra?: Record<string, unknown>): Promise<BridgeSnapshot | null> => {
    return new Promise((resolve) => {
      const id = ++idRef.current
      pending.current.set(id, resolve)
      window.postMessage({ [KEY]: { kind: 'request', id, request: { type, ...extra } } }, location.origin)
      window.setTimeout(() => {
        if (pending.current.delete(id)) resolve(null)
      }, 1200)
    })
  }, [])

  // AUTO SIGN-IN handoff: you're on Nomik signed in, so OUR session can mint the extension a session
  // and hand it over — no popup, no click. (launchWebAuthFlow can't do this: it runs in a separate
  // cookie partition and never sees your real login.) Falls back to the extension popup only if there
  // is genuinely no session. Once per page load.
  const autoSignIn = useCallback(async () => {
    try {
      const r = await fetch('/v1/auth/oauth/extension-session', { method: 'POST', credentials: 'include' })
      if (!r.ok) return
      const t = (await r.json()) as { access_token?: string; refresh_token?: string; expires_in?: number }
      if (t.access_token && t.refresh_token) {
        void request('set_session', { accessToken: t.access_token, refreshToken: t.refresh_token, expiresIn: t.expires_in ?? 1800 })
      }
    } catch {
      /* offline / no session — the popup's Sign in button remains the fallback */
    }
  }, [request])

  const refreshStatus = useCallback(async () => {
    const s = await request('get_status')
    if (s) {
      setInstalled(true)
      setSnap(s)
      if (s.state === 'signed_out' && !autoAuthTried.current) {
        autoAuthTried.current = true
        void autoSignIn()
      }
    }
  }, [request, autoSignIn])

  const accept = useCallback((pairingCode: string) => {
    setSnap((s) => ({ ...s, pending: undefined, state: 'active' })) // optimistic: hide the card immediately
    void request('accept_pairing', { pairingCode }).then(() => refreshStatus())
  }, [request, refreshStatus])

  const reject = useCallback((pairingCode: string) => {
    setSnap((s) => ({ ...s, pending: undefined, state: 'idle' }))
    void request('reject_pairing', { pairingCode }).then(() => refreshStatus())
  }, [request, refreshStatus])

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      // SECURITY — the bridge content script runs on OUR origin and posts to location.origin
      // (see `request` below). Accept bridge envelopes only from the same origin; a cross-origin
      // frame must not be able to spoof "extension installed" / drive its state.
      if (ev.origin !== window.location.origin) return
      const env = (ev.data as Record<string, unknown> | null)?.[KEY] as ResponseEnvelope | undefined
      if (!env) return
      if (env.kind === 'present') {
        setInstalled(true)
        void refreshStatus()
      } else if (env.kind === 'response' && typeof env.id === 'number') {
        const cb = pending.current.get(env.id)
        if (cb) {
          pending.current.delete(env.id)
          cb(env.response ?? null)
        }
      }
    }
    window.addEventListener('message', onMessage)
    void refreshStatus() // proactive probe (covers announce-before-mount)
    // Poll so a pairing request raised while the user is in the app surfaces promptly (≤2s) without
    // them opening the extension popup. Light — one postMessage round-trip.
    const interval = window.setInterval(() => void refreshStatus(), 2000)
    const onFocus = () => void refreshStatus()
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('focus', onFocus)
      window.clearInterval(interval)
    }
  }, [refreshStatus])

  return { installed, state: snap.state, pending: snap.pending, active: snap.active, accept, reject }
}
