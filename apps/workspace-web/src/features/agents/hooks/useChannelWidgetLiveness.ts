// W-5 — living-widget liveness for the active channel.
//
// Generalizes the shipped approval-transition push (useApprovalState) into the generic widget path:
// the SAME pooled events socket, an id-matched overlay, push-driven. Two paths feed ONE monotonic
// overlay (`applyVersion`) that replaces ONLY `message.widget` keyed by the widget's stable id —
// message id / seq / array position / content are preserved, the durable channel record is never
// rewritten:
//   1. In-session — a `kind:'widget'` event (BoardService watches AGENT_WIDGETS → emits on every
//      widget_update) carries {id, version, doc}. Inline (MessageRow) and the docked WidgetPane both
//      read `message.widget`, so one cache overlay updates both surfaces together.
//   2. On-load / reload — the durable transcript carries only the seed doc (widget_post); for each
//      message hosting a living widget (`widget.id` set) hydrate the canonical {doc, version} via GET
//      /widgets/:id exactly once per id. Late joiners and hard reloads see the latest version, not v1.
//
// The version gate is load-bearing: it makes the two paths order-independent (a slow hydrate GET that
// resolves AFTER a newer live event must NOT clobber it) and drops redundant re-renders when one path
// has already applied a version. Mounted once per channel from AgentMessagingLayout; non-living
// widgets (no `widget.id` — approval cards, one-shot connector cards) match neither path.

import { useCallback, useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'
import { overlayWidget } from '../lib/channelMerge'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { useSandboxEventSocket } from './useSandboxEventSocket'
import type { AgentEvent, ChannelMessage } from '../types'

export function useChannelWidgetLiveness(
  channelId: string | null,
  messages: readonly ChannelMessage[],
): void {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const active = Boolean(channelId && workspaceId)
  // Per-channel ledgers, reset on channel change: `hydrated` fires the load-time GET once per id (the
  // overlay re-renders `messages` → this effect re-runs; without it that loops); `applied` records the
  // last version overlaid per id so a slow hydrate can't clobber a newer live event (and vice-versa).
  const hydratedRef = useRef<Set<string>>(new Set())
  const appliedRef = useRef<Map<string, number>>(new Map())
  useEffect(() => {
    hydratedRef.current = new Set()
    appliedRef.current = new Map()
  }, [channelId])

  // Monotonic overlay: apply a widget doc only if its version is newer than the last one applied.
  const applyVersion = useCallback(
    (id: string, version: number, doc: unknown) => {
      if (!channelId || !workspaceId) return
      if (version <= (appliedRef.current.get(id) ?? 0)) return
      appliedRef.current.set(id, version)
      const key = messagingKeys.channelMessages(workspaceId, channelId)
      qc.setQueryData<ChannelMessage[]>(key, (old) => (old ? overlayWidget(old, id, doc) : old))
      // A living widget can also live in a thread of this channel (e.g. a connect card the agent
      // suggested inside a thread). Overlay every thread transcript of this channel by prefix so it
      // flips in place there too — overlayWidget is a no-op on caches that don't host the id.
      qc.setQueriesData<ChannelMessage[]>(
        { queryKey: ['thread', workspaceId, channelId], exact: false },
        (old) => (old ? overlayWidget(old, id, doc) : old),
      )
    },
    [qc, channelId, workspaceId],
  )

  // 1. In-session — the event carries the new doc; no re-fetch.
  const apply = useCallback(
    (e: AgentEvent) => {
      if (e.kind !== 'widget') return
      const d = e.detail as { id?: string; version?: number; doc?: unknown } | undefined
      if (!d?.id || !d.doc) return
      applyVersion(d.id, d.version ?? 1, d.doc)
    },
    [applyVersion],
  )
  useSandboxEventSocket(apply, active)

  // 2. On-load — hydrate the canonical doc for each living widget in the transcript (once per id).
  useEffect(() => {
    if (!active) return
    let cancelled = false
    for (const m of messages) {
      if (m.kind === 'system') continue
      const w = m.widget as { id?: unknown } | undefined
      const id = typeof w?.id === 'string' ? w.id : null
      if (!id || hydratedRef.current.has(id)) continue
      hydratedRef.current.add(id)
      agentMessagingApi
        .getWidget(id)
        .then((res) => {
          // version ≤ 1 ⇒ still the seed already rendered from the durable message — no overlay.
          if (cancelled || !res?.doc || res.version <= 1) return
          applyVersion(id, res.version, res.doc)
        })
        .catch(() => {
          // Transport hiccup — drop the ledger entry so a later transcript change retries.
          hydratedRef.current.delete(id)
        })
    }
    return () => {
      cancelled = true
    }
  }, [messages, active, applyVersion])
}
