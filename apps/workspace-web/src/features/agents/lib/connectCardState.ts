// Derive the displayed state of every `card.connect` block from the SOURCE OF TRUTH (the workspace's
// connector bindings) rather than from an agent-authored widget flip.
//
// Connection state is owned by workspaces-api (workspace.connector_binding.status). The chat card is
// a workspace-web surface and reads that truth directly via the ['connectors', ws, 'bindings'] query
// (useConnectorBindings) — the SAME query the Manage › Connectors page uses. An ACTIVE binding for the
// block's connector kind ⇒ 'connected', authoritatively. While the operator is mid-connect we show an
// OPTIMISTIC 'connecting'/'failed' hint (connectCardStore) until truth catches up.
//
// Truth ALWAYS wins: an active binding overrides any optimistic hint AND any state an older agent
// build may have written into the widget doc (the retired in-place flip path — fireContinuationActivated
// → flipConnectCard). That is what makes the card correct regardless of agent liveness or sandbox
// image age, and what dissolves the prior "stuck on connecting…" bug class: the optimistic hint can no
// longer shadow the real state, because the real state is computed here, not patched on top.

import type { BlockKitDoc } from '@nomik/widgets/types'

export type ConnectOptimistic = 'connecting' | 'failed'
type ConnectState = 'idle' | 'connecting' | 'connected' | 'failed'

export function deriveConnectCardDoc(
  doc: BlockKitDoc,
  activeKinds: ReadonlySet<string>,
  optimistic: ReadonlyMap<string, ConnectOptimistic>,
): BlockKitDoc {
  let changed = false
  const blocks = doc.blocks.map((b) => {
    if (b.type !== 'card.connect') return b
    const next: ConnectState = activeKinds.has(b.connector)
      ? 'connected'
      : (optimistic.get(b.connector) ?? 'idle')
    if (b.state === next) return b
    changed = true
    return { ...b, state: next }
  })
  // Preserve referential equality when nothing changed — the renderer memoizes blocks by reference.
  return changed ? { ...doc, blocks } : doc
}
