import { useCallback, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { connectionsApi } from '@/features/connectors/manage/api/connectionsApi'
import { workspaceApiClient, WORKSPACES_API_URL } from '@/shared/api/client'

// SECURITY — the OAuth popup's callback page (served by workspaces-api) postMessages back. Accept ONLY
// from the workspaces-api origin (where that page lives) or our own app origin; a foreign window can
// otherwise postMessage a spoofed `{source:'nomik-oauth-callback',status:'success'}`. Derived from
// runtimeConfig, not hardcoded.
function isTrustedOAuthOrigin(origin: string): boolean {
  if (typeof window !== 'undefined' && origin === window.location.origin) return true
  try { return origin === new URL(WORKSPACES_API_URL).origin } catch { return false }
}

// Context Genesis — the REAL Gmail connection. The sweep reads the owner's connected Google account
// (DC1: owner-private — `bindingScope: 'principal'`, just this human, never shared) at the HEADERS-ONLY
// staged scope (`scopeStage: 'metadata'` → gmail.metadata, which physically cannot read bodies; B0 §7.1).
// This hook reports whether Gmail is connected and runs the OAuth code-grant when it isn't: open the
// provider popup, wait for the workspaces-api callback page to postMessage back, then refetch.

const GOOGLE = 'google_workspace'

export function useGmailConnect(wsId: string) {
  const qc = useQueryClient()
  const { data: bindings, isLoading } = useQuery({
    queryKey: ['gmail-binding', wsId],
    queryFn: () => connectionsApi.listBindings(wsId),
    enabled: !!wsId,
    staleTime: 10_000,
  })
  const account = (bindings ?? []).find((b) => b.kind === GOOGLE && b.status === 'active')?.label ?? null
  const connected = !!account || (bindings ?? []).some((b) => b.kind === GOOGLE && b.status === 'active')
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const connect = useCallback(async (): Promise<boolean> => {
    setConnecting(true)
    setError(null)
    try {
      // Headers-only staged scope (gmail.metadata) + owner-private binding. connectionsApi.oauthStart
      // doesn't expose scopeStage, so post the start directly — the body shape is the same endpoint.
      const res = await workspaceApiClient.post<{ data?: { redirectUrl?: string }; redirectUrl?: string }>(
        `/v1/workspaces/${encodeURIComponent(wsId)}/connectors/${GOOGLE}/oauth/start`,
        { bindingScope: 'principal', scopeStage: 'metadata' },
      )
      const redirectUrl = res.data?.data?.redirectUrl ?? res.data?.redirectUrl
      if (!redirectUrl) { setError('Could not start the Google connection.'); return false }

      const popup = window.open(redirectUrl, 'nomik-oauth', 'popup,width=540,height=720')
      if (!popup) { setError('Popup blocked — allow popups for this site and try again.'); return false }

      const result = await new Promise<'success' | 'closed'>((resolve) => {
        const onMsg = (e: MessageEvent): void => {
          if (!isTrustedOAuthOrigin(e.origin)) return
          const d = e.data
          if (d && d.source === 'nomik-oauth-callback' && d.kind === GOOGLE) { cleanup(); resolve(d.status === 'success' ? 'success' : 'closed') }
        }
        const poll = window.setInterval(() => { if (popup.closed) { cleanup(); resolve('closed') } }, 500)
        const cleanup = (): void => { window.removeEventListener('message', onMsg); window.clearInterval(poll) }
        window.addEventListener('message', onMsg)
      })

      await qc.invalidateQueries({ queryKey: ['gmail-binding', wsId] })
      const fresh = await connectionsApi.listBindings(wsId)
      const ok = fresh.some((b) => b.kind === GOOGLE && b.status === 'active')
      if (!ok && result === 'closed') setError('Connection cancelled — try again to read your inbox.')
      return ok
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the Google connection.')
      return false
    } finally {
      setConnecting(false)
    }
  }, [wsId, qc])

  return { connected, account, connecting, error, connect, checking: isLoading }
}
