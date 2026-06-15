// Optimistic display state for in-chat `card.connect` widgets, keyed by connector kind.
//
// Connection truth lives in workspaces-api (workspace.connector_binding.status) and reaches the FE
// via the ['connectors', ws, 'bindings'] query. But the moment between the operator clicking Connect
// and that binding going active is out-of-band (OAuth happens in a popup, api-key paste round-trips),
// so we show an OPTIMISTIC hint until truth catches up:
//   - 'connecting' — Connect clicked, awaiting activation.
//   - 'failed'     — the OAuth popup reported an error (status:'error').
//
// This is a workspace-scoped singleton (not per-MessageRow useState) on purpose: the old per-row
// state was lost on scroll/remount, and — critically — it had no authoritative state to yield to, so
// it stuck on "connecting…" forever. Here the hint is reconciled against the bindings query by
// useConnectorActivationSync, which clears a kind the instant its binding is observed active.

import { create } from 'zustand'

export type ConnectOptimistic = 'connecting' | 'failed'

interface ConnectCardState {
  /** kind → optimistic hint. Absent kinds derive from the source of truth (active binding) or 'idle'. */
  optimistic: Readonly<Record<string, ConnectOptimistic>>
  markConnecting: (kind: string) => void
  markFailed: (kind: string) => void
  clear: (kind: string) => void
  /** Clear several kinds at once (called when their bindings are observed active). */
  clearKinds: (kinds: Iterable<string>) => void
}

export const useConnectCardStore = create<ConnectCardState>((set) => ({
  optimistic: {},
  markConnecting: (kind) =>
    set((s) => (s.optimistic[kind] === 'connecting' ? s : { optimistic: { ...s.optimistic, [kind]: 'connecting' } })),
  markFailed: (kind) =>
    set((s) => (s.optimistic[kind] === 'failed' ? s : { optimistic: { ...s.optimistic, [kind]: 'failed' } })),
  clear: (kind) =>
    set((s) => {
      if (!(kind in s.optimistic)) return s
      const next = { ...s.optimistic }
      delete next[kind]
      return { optimistic: next }
    }),
  clearKinds: (kinds) =>
    set((s) => {
      let changed = false
      const next = { ...s.optimistic }
      for (const k of kinds) {
        if (k in next) {
          delete next[k]
          changed = true
        }
      }
      return changed ? { optimistic: next } : s
    }),
}))
