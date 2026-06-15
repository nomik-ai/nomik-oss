// 🟡 INFRASTRUCTURE LAYER — Records Plane: the live-update firehose (RECORDS-NOTION-GRADE-SPEC §7.4).
//
// A best-effort, IDS-ONLY signal published on every record write so every open record view refetches live
// (Notion-style multiplayer). The events WS is workspace-GLOBAL — delivered to every member's always-on socket
// — so this NEVER carries field values, only { objectType, recordId, op }; the FE responds by invalidating the
// records-list query, and that refetch is RLS/membership-scoped (a non-viewer sees nothing new). The same
// leak-safety contract as the channel-list + connector liveness signals.
//
// Transport: CORE NATS pub/sub (at-most-once, like the connector path) on `t.<ws>.records.changed` — within
// the workspace account's granted `t.<ws>.>` subtree (packages/platform/src/nats-accounts). A liveness signal
// needs no durability: a missed event is covered by the FE's normal refetch cadence, and a bus hiccup must
// never break a write — so this is FIRE-AND-FORGET (never awaited on the write path).

import { StringCodec } from 'nats';
import type { Logger } from 'winston';

const sc = StringCodec();

/** The minimal slice of EventsBusPool this needs — the late-bound `{ getBus }` Container already exposes. */
export interface RecordsBusPool {
  getBus(workspaceId: string): Promise<{ nc: { publish(subject: string, data: Uint8Array): void } } | null>;
}

export class RecordsLiveness {
  constructor(private readonly pool: RecordsBusPool | undefined, private readonly logger: Logger) {}

  /** Signal that a record changed. `recordId` may be null (bulk import); `op` ∈ create|update|link|comment.
   *  Fire-and-forget: resolves the bus, core-publishes the ids-only payload, swallows any error. */
  emit(workspaceId: string, objectType: string, recordId: string | null, op: string): void {
    if (!this.pool || !workspaceId || !objectType) return;
    void this.pool.getBus(workspaceId)
      .then((bus) => {
        if (!bus?.nc) return; // pool not ready / workspace not attached → no-op
        bus.nc.publish(`t.${workspaceId}.records.changed`, sc.encode(JSON.stringify({ objectType, recordId, op })));
      })
      .catch((err) => { this.logger.debug?.('records.liveness.skip', { err: (err as Error)?.message }); });
  }
}
