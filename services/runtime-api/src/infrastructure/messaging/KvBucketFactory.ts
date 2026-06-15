// 🟡 INFRASTRUCTURE LAYER — JetStream KV bucket factory.
//
// Extracted from NatsAgentMessagingGateway (WS-CONTAINER R12, first extractor).
// The gateway used to hold five private `xxxKvFor(wsId)` helpers; they all
// follow the same pattern (resolve the workspace's NATS connection via the
// pool, ask its JetStream for the bucket view). Factoring them out shrinks
// the god-class and makes future bucket additions a one-line change to ONE
// file instead of two.
//
// Per-workspace scoping: each workspace has its own NATS account (WS-ISO PR4),
// so each call resolves through the pool. Bucket NAMES are global but the
// underlying streams are account-scoped — no cross-tenant bleed.
//
// Behavior is byte-equivalent to the prior gateway methods; this is a pure
// extraction with no logic changes.

import type { KV } from 'nats';
import {
  TASKS_BUCKET,
  FLOOR_BUCKET,
  FLOOR_TTL_MS,
  WIDGETS_BUCKET,
  WIDGET_DRAFTS_BUCKET,
  WIDGET_DRAFT_TTL_MS,
} from '../../domain/messaging/Board';
import { WORKFLOWS_BUCKET } from '../../domain/messaging/Workflow';
import { DRAFTS_BUCKET, DRAFT_TTL_MS } from '../../domain/messaging/Draft';
import type { NatsConnectionProvider } from './NatsConnectionProvider';

// AGENT-TOOL-PLANE.md §13 Phase 15 — ask_user adaptive elicitation.
// Migration 005 creates this bucket with 5-min TTL; keep the constants colocated so the gateway
// doesn't need to mirror them. The ask record's terminal state (answered / declined / expired)
// rides through this bucket; durable audit goes to platform.request_log via the controller.
const ASKS_BUCKET = 'AGENT_ASKS';
const ASKS_TTL_MS = 5 * 60_000;

// APPROVAL-FLOW-REDESIGN v0.2 Phase θ — fire-once ledger for SopSweeperService.
// Migration 007 creates this bucket with 24h TTL. Closes R7 (in-memory
// `Set<string>` ledgers wiped on restart → duplicate reminders/escalations).
const SOP_LEDGER_BUCKET = 'AGENT_SOP_LEDGER';
const SOP_LEDGER_TTL_MS = 24 * 60 * 60_000;

// MESSAGING-DELIVERY-AUDIT §F1 — per-workspace killswitch mirror (created by bootstrapWorkspace, not a
// migration — NATS migrations are a no-op under per-account mode). Single key: `paused`.
const KILLSWITCH_BUCKET = 'AGENT_KILLSWITCH';

export class KvBucketFactory {
  constructor(private readonly pool: NatsConnectionProvider) {}

  async tasks(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(TASKS_BUCKET, { history: 1 });
  }

  // MESSAGING-DELIVERY-AUDIT §F1 — per-workspace killswitch mirror. Postgres `killswitch_at` is the
  // system of record; this KV is its data-plane mirror that the in-sandbox worker SEEDS at boot and
  // WATCHES (single key `paused`). Single writer (the killswitch-invalidate subscriber) ⇒ no races.
  async killswitch(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(KILLSWITCH_BUCKET, { history: 1 });
  }


  async floor(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(FLOOR_BUCKET, { history: 1, ttl: FLOOR_TTL_MS });
  }

  async workflows(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(WORKFLOWS_BUCKET, { history: 1 });
  }

  async drafts(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(DRAFTS_BUCKET, { history: 1, ttl: DRAFT_TTL_MS });
  }

  async asks(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(ASKS_BUCKET, { history: 1, ttl: ASKS_TTL_MS });
  }

  /** W-5 — living agent-authored widgets (widget_post/widget_update). Persistent (no TTL);
   *  the gateway's getWidget read hydrates the FE's `?widget=`/inline surfaces from here. */
  async widgets(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(WIDGETS_BUCKET, { history: 1 });
  }

  /** Two-way binding Phase 1 — ephemeral in-progress widget input (the operator's draft). TTL'd so
   *  abandoned drafts decay; the in-sandbox agent reads the SAME per-account bucket via its MCP
   *  `widget_draft_get` tool (same name + TTL keeps create-on-access idempotent across both sides). */
  async widgetDrafts(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(WIDGET_DRAFTS_BUCKET, { history: 1, ttl: WIDGET_DRAFT_TTL_MS });
  }

  /** APPROVAL-FLOW-REDESIGN v0.2 Phase θ — fire-once ledger for SopSweeperService.
   *  Bucket has 24h TTL so entries auto-decay; the sweeper just checks
   *  presence/absence (no value parsing). Restart-survivable (R7 closed). */
  async sopLedger(wsId: string): Promise<KV> {
    return (await this.pool.get(wsId)).jetstream().views.kv(SOP_LEDGER_BUCKET, { history: 1, ttl: SOP_LEDGER_TTL_MS });
  }
}
