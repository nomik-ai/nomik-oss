// 🔵 APPLICATION LAYER — B3 Context Genesis: the needs-you read (G7). Ranks the persisted thread
// engagement across BOTH worlds — human reach-ins outrank automated/transactional noise (F5 isHuman) —
// using the pure ThreadIntent ranking. Thin: the engine (ThreadIntent.ts) does the work; this wires it
// to the source + the HTTP shape.

import { rankNeedsYou, type ThreadIntent, type NeedsYouList } from './ThreadIntent';

/** The persisted thread engagement for the active workspace (RLS-scoped). The PRODUCER is the sweep's
 *  engagement persistence (B4): an engagement edge in the resolved graph (predicate `'engagement'`)
 *  whose value is the JSON-encoded {@link ThreadIntent}. Empty until that producer lands — the engine +
 *  ranking are ready now, so the needs-you surface lights up the moment engagement is written, with no
 *  code change. The encapsulated SQL lives in the infrastructure reader (the only layer that may touch
 *  the graph tables); this port stays storage-agnostic. */
export interface NeedsYouSource {
  listThreadIntents(): Promise<ThreadIntent[]>;
}

export class NeedsYouUseCase {
  constructor(private readonly source: NeedsYouSource) {}

  /** The G7 surface: { needsYou (human, ball-in-your-court), admin (automated), waitingOnThem }. */
  async list(): Promise<NeedsYouList> {
    return rankNeedsYou(await this.source.listThreadIntents());
  }
}
