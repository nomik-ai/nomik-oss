import { describe, expect, it } from 'vitest'
import type { BlockKitDoc } from '@nomik/widgets/types'
import { deriveConnectCardDoc, type ConnectOptimistic } from './connectCardState'

// Minimal card.connect doc factory. `state` is whatever the seed/overlay last carried (we IGNORE it
// and recompute from truth) — defaulting to 'idle' (the seed value connector_suggest writes).
const doc = (connector: string, state: 'idle' | 'connecting' | 'connected' | 'failed' = 'idle'): BlockKitDoc =>
  ({
    schema: 'nomik.widget.v1',
    source: { app: 'connectors' },
    id: `connect.agent-1.${connector}`,
    blocks: [
      {
        type: 'card.connect',
        connector,
        displayName: connector,
        reason: 'connect it',
        cta: { action_id: 'connect', label: 'Connect', mode: 'oauth' },
        state,
      },
      { type: 'text', text: 'caption' },
    ],
  }) as unknown as BlockKitDoc

const stateOf = (out: BlockKitDoc) =>
  (out.blocks.find((b) => b.type === 'card.connect') as { state?: string } | undefined)?.state

const opt = (entries: Array<[string, ConnectOptimistic]> = []) => new Map<string, ConnectOptimistic>(entries)

describe('deriveConnectCardDoc — truth-driven connect card state', () => {
  it('shows idle when there is no active binding and no optimistic hint (same ref)', () => {
    const d = doc('github', 'idle')
    const out = deriveConnectCardDoc(d, new Set(), opt())
    expect(stateOf(out)).toBe('idle')
    expect(out).toBe(d) // nothing changed
  })

  it('shows connecting from the optimistic hint while no binding is active yet', () => {
    const out = deriveConnectCardDoc(doc('github'), new Set(), opt([['github', 'connecting']]))
    expect(stateOf(out)).toBe('connecting')
  })

  it('shows connected from an ACTIVE binding (source of truth)', () => {
    const out = deriveConnectCardDoc(doc('github'), new Set(['github']), opt())
    expect(stateOf(out)).toBe('connected')
  })

  // The core regression: an active binding must beat the optimistic 'connecting' hint — the card can
  // no longer stick on "connecting…" after a real connect, because truth is computed, not patched over.
  it('an active binding overrides the optimistic connecting hint', () => {
    const out = deriveConnectCardDoc(doc('github'), new Set(['github']), opt([['github', 'connecting']]))
    expect(stateOf(out)).toBe('connected')
  })

  // Decouples from the retired agent flip: even if a stale sandbox flipped the doc to 'connected'/'failed',
  // we recompute from bindings. No active binding ⇒ idle, regardless of what the doc carried.
  it('ignores a stale agent-written doc state and recomputes from truth', () => {
    const out = deriveConnectCardDoc(doc('github', 'connected'), new Set(), opt())
    expect(stateOf(out)).toBe('idle')
  })

  it('shows failed from the optimistic hint (OAuth error) when no binding is active', () => {
    const out = deriveConnectCardDoc(doc('github'), new Set(), opt([['github', 'failed']]))
    expect(stateOf(out)).toBe('failed')
  })

  it('an active binding overrides a stale failed hint', () => {
    const out = deriveConnectCardDoc(doc('github'), new Set(['github']), opt([['github', 'failed']]))
    expect(stateOf(out)).toBe('connected')
  })

  it('scopes by connector kind — a different kind is unaffected', () => {
    const out = deriveConnectCardDoc(doc('slack'), new Set(['github']), opt([['github', 'connecting']]))
    expect(stateOf(out)).toBe('idle')
  })

  it('leaves non-card.connect blocks untouched', () => {
    const out = deriveConnectCardDoc(doc('github'), new Set(['github']), opt())
    expect(out.blocks[1]).toEqual({ type: 'text', text: 'caption' })
  })
})
