// Reconciles the optimistic connect-card hints (connectCardStore) against the source of truth
// (the workspace bindings query), so a `card.connect` flips to 'connected' the moment its binding
// goes active — no agent, no widget KV flip, no sandbox-image dependency. Mounted once per channel
// from AgentMessagingLayout (next to useChannelWidgetLiveness).
//
// Signals feed ONE source of truth (the ['connectors', ws, 'bindings'] query); the card derives from
// it in MessageRow:
//   1. PRIMARY — instant push. runtime-api re-emits the workspace's `connector.{activated,revoked}`
//      NATS events as a `kind:'connector'` AgentEvent on the events socket (BoardService). Fires for
//      EVERY activation path — OAuth, api-key paste, agent-initiated, a teammate, another device — so
//      the card flips from truth with no latency and no per-path special-casing.
//   2. OAuth popup hand-shake — the callback page postMessages `{source:'nomik-oauth-callback', kind,
//      status}` to window.opener. Redundant with the push for OAuth but free + same-tab instant; it
//      also surfaces status:'error' (which the push can't, since a failed OAuth creates no binding).
//   3. Bounded poll-while-connecting — the reconnect-flap FALLBACK for the push (core pub/sub is
//      at-most-once). Self-terminating: runs only while an optimistic 'connecting' is outstanding,
//      and reverts an abandoned connect to idle after CONNECT_TIMEOUT_MS.
//   4. Clear-on-active — when a kind's binding is observed active, drop its optimistic hint.

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { WORKSPACES_API_URL } from '@/shared/api/client'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { useSandboxEventSocket } from '@/features/agents/hooks/useSandboxEventSocket'
import type { AgentEvent } from '@/features/agents/types'
import { useConnectCardStore } from '../stores/connectCardStore'
import { useConnectorBindings } from './useConnectorBindings'

// A connect that doesn't activate within this window is treated as abandoned (consent modal cancelled,
// popup closed, provider login dropped): the optimistic 'connecting' hint reverts to idle and the poll
// stops. The always-on postMessage listener + window-focus refetch still flip the card if it completes
// later — this only bounds the active poll so it can't run forever.
const CONNECT_TIMEOUT_MS = 120_000

// SECURITY — the OAuth callback page (workspaces-api ConnectorsController.callbackPage) postMessages
// to window.opener. Accept the message ONLY from a trusted origin: the workspaces-api origin (where the
// callback page is served) OR our own app origin (it may relay same-origin in some deploy topologies).
// Derived from runtimeConfig, never hardcoded. A foreign page can postMessage a fake
// `{source:'nomik-oauth-callback'}` to spoof a connect; the origin gate is the real guard.
function isTrustedOAuthOrigin(origin: string): boolean {
  if (typeof window !== 'undefined' && origin === window.location.origin) return true
  try { return origin === new URL(WORKSPACES_API_URL).origin } catch { return false }
}

export function useConnectorActivationSync(): void {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const optimistic = useConnectCardStore((s) => s.optimistic)
  const markFailed = useConnectCardStore((s) => s.markFailed)
  const clearKinds = useConnectCardStore((s) => s.clearKinds)

  // 'connecting' kinds drive the poll; ANY optimistic kind keeps truth fetched so it can be cleared.
  const connectingKinds = useMemo(
    () => Object.keys(optimistic).filter((k) => optimistic[k] === 'connecting'),
    [optimistic],
  )
  const optimisticKinds = useMemo(() => Object.keys(optimistic), [optimistic])
  const waiting = connectingKinds.length > 0
  const { activeKinds } = useConnectorBindings(workspaceId, optimisticKinds.length > 0)

  const invalidateBindings = useCallback(() => {
    if (!workspaceId) return
    void qc.invalidateQueries({ queryKey: ['connectors', workspaceId, 'bindings'] })
  }, [qc, workspaceId])

  // (1) PRIMARY — instant push from the workspace events socket (BoardService re-emits
  // connector.{activated,revoked}). Any connector event for this workspace → refetch the truth.
  const onConnectorEvent = useCallback(
    (e: AgentEvent) => { if (e.kind === 'connector') invalidateBindings() },
    [invalidateBindings],
  )
  useSandboxEventSocket(onConnectorEvent, Boolean(workspaceId))

  // (2) OAuth popup hand-shake.
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      if (!isTrustedOAuthOrigin(e.origin)) return
      const d = e.data as { source?: string; kind?: string; status?: string } | null
      if (!d || d.source !== 'nomik-oauth-callback') return
      if (typeof d.kind === 'string' && d.status === 'error') markFailed(d.kind)
      invalidateBindings() // status:'connected' → refetch confirms active → cleared by (3).
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [invalidateBindings, markFailed])

  // (3) Bounded poll-while-connecting — the flap FALLBACK for the push. Stamp when each kind started
  // connecting so the poll self-terminates (and the hint reverts to idle) for an abandoned connect.
  const startedAtRef = useRef<Map<string, number>>(new Map())
  useEffect(() => {
    const m = startedAtRef.current
    const now = Date.now()
    for (const k of connectingKinds) if (!m.has(k)) m.set(k, now)
    for (const k of [...m.keys()]) if (!connectingKinds.includes(k)) m.delete(k)
  }, [connectingKinds])
  useEffect(() => {
    if (!waiting || !workspaceId) return
    const id = setInterval(() => {
      const now = Date.now()
      const expired = connectingKinds.filter((k) => now - (startedAtRef.current.get(k) ?? now) > CONNECT_TIMEOUT_MS)
      if (expired.length) clearKinds(expired) // abandoned connect → revert to idle, stop polling
      invalidateBindings()
    }, 2500)
    return () => clearInterval(id)
  }, [waiting, workspaceId, connectingKinds, invalidateBindings, clearKinds])

  // (4) Truth caught up — drop optimistic hints for kinds now active.
  useEffect(() => {
    if (optimisticKinds.length === 0) return
    const done = optimisticKinds.filter((k) => activeKinds.has(k))
    if (done.length) clearKinds(done)
  }, [optimisticKinds, activeKinds, clearKinds])
}
