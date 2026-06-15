// 🟢 APPLICATION LAYER — next-UX P3 (frame f16): the live cost fan-out.
//
// CostConsumer + the HTTP surface run in ONE workspaces-api process, so the live
// dashboard push needs no broker hop: the consumer publishes each freshly-inserted
// turn (and every cap evaluation) into this in-process hub, and GET /api/usage/stream
// subscribers fan it out as SSE. Plain Map<workspaceId, Set<listener>> — no Redis, no
// EventEmitter ceremony; a listener throwing never starves its siblings.
//
// Scale note (deliberate v1 bound): a multi-instance deploy would need a shared
// transport (the cap envelopes already ride NATS; the stream could subscribe there
// instead) — that swap stays inside this hub's two-method surface.

import type { CapState } from '../domain/types';
import type { CapWindowSnapshot } from './CapService';

export type CostStreamEvent =
  /** One billed turn, straight off the fresh cost_event insert. */
  | {
      kind: 'turn';
      ts: string;
      agentId: string;
      model: string;
      costUsd: number;
      tokensIn: number;
      tokensOut: number;
      tokensCacheRead: number;
      tokensCacheWrite: number;
    }
  /** The cap classification the same insert triggered (only sent when caps exist). */
  | { kind: 'cap'; state: CapState; perWindow: CapWindowSnapshot[] };

export class CostStreamHub {
  private readonly listeners = new Map<string, Set<(evt: CostStreamEvent) => void>>();

  publish(workspaceId: string, evt: CostStreamEvent): void {
    const set = this.listeners.get(workspaceId);
    if (!set) return;
    for (const fn of set) {
      try { fn(evt); } catch { /* one slow/broken subscriber never starves the rest */ }
    }
  }

  subscribe(workspaceId: string, fn: (evt: CostStreamEvent) => void): () => void {
    let set = this.listeners.get(workspaceId);
    if (!set) { set = new Set(); this.listeners.set(workspaceId, set); }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(workspaceId);
    };
  }
}
