// 🟡 INFRASTRUCTURE LAYER - WS3 cap-hard → pause bridge.
//
// Per locked decision §216 (grace + block-next): when a workspace crosses its
// hard cap, the next turn is refused via the existing budget-pause control
// path. workspaces-api/modules/cost/CostConsumer evaluates the cap on every
// insert and publishes `cost.cap.hard.<workspaceId>` envelopes (defined by
// @nomik/platform/events CostCapHardSchema).
//
// This subscriber runs ON runtime-api (the service that owns the gateway and
// the worker-control subjects). It enumerates workspaces at boot, opens one
// NATS connection per workspace via NatsConnectionProvider, subscribes to the
// per-workspace cap-hard subject, and on each event calls
// gateway.pauseWorkspaceAgents(wsId) — which broadcasts
// `set_thread_budget: 0` to the workspace's control.all subject. Worker's
// concurrent control listener picks it up immediately and refuses next turns.
//
// Why per-workspace pool (not a single system-account sub): the worker's cap
// event publish lives INSIDE the workspace's NATS account (account-per-tenant
// isolation, WS-ISO PR4 P3). A cross-account subscribe needs explicit
// imports/exports; reusing the per-workspace pool sidesteps that — same
// pattern as workspaces-api CostConsumer.
//
// Hot-add (P1-31): a workspace created AFTER runtime-api last booted is attached
// via `attachWorkspaceById(wsId)`, which workspaces-api's CreateWorkspaceUseCase
// calls post-commit through the `_s2s/workspaces/:id/cap-hard-attach` route (same
// posture as its CostConsumer/EventsBusPool hot-adds). Idempotent — a re-attach is
// a no-op. If the hot-add misses (caller skipped it, process restarted mid-flight),
// the boot-time enumeration in start() reconciles. Before this existed, a post-boot
// workspace's cost.cap.hard.<wsId> events had no subscriber, so its agents kept
// spending past the hard cap until the next runtime-api restart.

import { StringCodec, type Subscription } from 'nats';
import type { Database } from '@nomik/platform';
import { withNatsTrace } from '@nomik/platform';
import type { NatsConnectionProvider } from './NatsConnectionProvider';

const sc = StringCodec();

// Minimal logger surface — accepts winston's default export (which has these
// methods bound) without dragging in the full Logger type. Avoids tsconfig
// moduleResolution gymnastics for the @nomik/platform/events subpath import.
export interface MinLogger {
  info?(msg: string, meta?: any): void;
  warn?(msg: string, meta?: any): void;
  error?(msg: string, meta?: any): void;
  debug?(msg: string, meta?: any): void;
}

// Structural type matching the relevant slice of @nomik/platform/events
// CostCapHard. The subscriber only reads these for audit logging; the pause
// keys on the subject's workspaceId, not the envelope, so a malformed payload
// cannot misroute.
interface CostCapHardLike {
  workspaceId?: string;
  payload?: {
    actualUsd?: number;
    limitUsd?: number;
    window?: string;
  };
}

export interface CapHardHandler {
  pauseWorkspaceAgents(wsId: string, untilMs: number): Promise<void>;
}

// ~100 years — 'lifetime' caps have no window boundary, so they pause until the operator
// raises the cap (NatsAgentMessagingGateway.clearCostPause), represented as a far-future stamp.
const LIFETIME_PAUSE_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/** The epoch-ms until which a cost-cap-hard pause should hold: the NEXT UTC window boundary for
 *  day/month caps (so a capped workspace self-resumes when the window rolls — no server sweep),
 *  or far-future for 'lifetime'/unknown. Mirrors windowStart() in PostgresCostLedgerRepository. */
export function costPauseUntilMs(window?: string, now: number = Date.now()): number {
  const d = new Date(now);
  if (window === 'day') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  if (window === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return now + LIFETIME_PAUSE_MS;
}

interface AttachedSub {
  workspaceId: string;
  sub: Subscription;
}

export class CostCapHardSubscriber {
  private subs: AttachedSub[] = [];
  // Per-workspace in-flight attach Promise so a hot-add concurrent with the boot
  // enumeration (or two concurrent hot-adds) coalesce on the same subscription
  // instead of racing into a double-subscribe. Mirrors CostConsumer.inFlight.
  private inFlight = new Map<string, Promise<void>>();
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly pool: NatsConnectionProvider,
    private readonly handler: CapHardHandler,
    private readonly logger: MinLogger
  ) {}

  // Enumerate every workspace, attach a cost.cap.hard.<wsId> subscription on
  // its NATS connection (the pool opens the connection on demand). Idempotent.
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM workspace.workspaces WHERE nats_account_seed_ciphertext IS NOT NULL`
    );

    // Phase E C7 — parallel attach (same rationale as EventsBusPool +
    // CostConsumer): sequential `for` bottlenecks on per-workspace NATS
    // handshake. Promise.allSettled tolerates per-workspace failures.
    const results = await Promise.allSettled(r.rows.map((row) => this.attach(row.id)));
    let attached = 0;
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'fulfilled') {
        attached++;
      } else {
        const err = result.reason as { message?: string } | Error | undefined;
        const errMsg = err instanceof Error ? err.message : (err?.message ?? String(err));
        this.logger.warn?.('cap-hard subscriber: attach failed', {
          workspaceId: r.rows[i]?.id,
          error: errMsg,
        });
      }
    }
    this.logger.info?.('cap-hard subscriber started', { workspaces: attached });
  }

  /** Hot-add a single workspace's cap-hard subscription post-commit. Idempotent —
   *  if the workspace is already subscribed, or an attach is in-flight (boot enum
   *  or a sibling hot-add), this awaits the existing attach instead of starting a
   *  duplicate. Bails with a warning if start() hasn't run yet; the boot
   *  enumeration reconciles when it does. Mirrors CostConsumer.attachWorkspaceById. */
  async attachWorkspaceById(workspaceId: string): Promise<void> {
    if (!this.running) {
      this.logger.warn?.('cap-hard subscriber: attachWorkspaceById called before start() — boot enumeration will reconcile', { workspaceId });
      return;
    }
    if (this.subs.some((s) => s.workspaceId === workspaceId)) return;
    const pending = this.inFlight.get(workspaceId);
    if (pending) { await pending; return; }
    await this.attach(workspaceId);
    this.logger.info?.('cap-hard subscriber: workspace hot-attached', { workspaceId });
  }

  // Idempotent attach guard — coalesces concurrent attaches (boot enum ∥ hot-add)
  // for the same workspace onto one subscription. The actual subscribe is in
  // attachUnchecked.
  private async attach(workspaceId: string): Promise<void> {
    if (this.subs.some((s) => s.workspaceId === workspaceId)) return;
    const pending = this.inFlight.get(workspaceId);
    if (pending) { await pending; return; }
    const job = this.attachUnchecked(workspaceId);
    this.inFlight.set(workspaceId, job);
    try {
      await job;
    } finally {
      this.inFlight.delete(workspaceId);
    }
  }

  private async attachUnchecked(workspaceId: string): Promise<void> {
    // pool.get() opens the per-workspace NATS connection lazily (decrypts the
    // account seed, mints user creds, connects). Returns a bundle exposing
    // .connection() — we sub on it directly.
    const ws = await this.pool.get(workspaceId);
    const nc = ws.connection();

    const sub = nc.subscribe(`cost.cap.hard.${workspaceId}`);
    this.subs.push({ workspaceId, sub });

    void (async () => {
      for await (const msg of sub) {
        // D-OBS-21 — continue the CostConsumer/CapEvaluation trace so the
        // workspace-pause action joins the cap-cross detection as one span.
        await withNatsTrace(msg, 'nats.handle.cost_cap_hard', async () => {
          // Parse opportunistically — the envelope carries workspaceId redundantly
          // (sanity check), and an actor field for audit. A malformed message
          // gets logged + skipped; the pause is keyed on the subject's wsId so
          // a bad envelope can't cause a wrong-workspace pause.
          let env: CostCapHardLike | null = null;
          try {
            env = JSON.parse(sc.decode(msg.data)) as CostCapHardLike;
          } catch {
            this.logger.warn?.('cap-hard subscriber: malformed envelope', { workspaceId });
          }
          if (env && env.workspaceId && env.workspaceId !== workspaceId) {
            this.logger.warn?.('cap-hard envelope wsId mismatches subject', {
              subjectWs: workspaceId,
              envelopeWs: env.workspaceId
            });
            return;
          }
          try {
            const untilMs = costPauseUntilMs(env?.payload?.window);
            await this.handler.pauseWorkspaceAgents(workspaceId, untilMs);
            this.logger.warn?.('cap-hard: workspace paused', {
              workspaceId,
              actualUsd: env?.payload?.actualUsd,
              limitUsd: env?.payload?.limitUsd,
              window: env?.payload?.window,
              untilMs
            });
          } catch (e: any) {
            this.logger.error?.('cap-hard: pause call failed', {
              workspaceId,
              error: e?.message || String(e)
            });
          }
        });
      }
    })();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const a of this.subs) {
      try { a.sub.unsubscribe(); } catch { /* */ }
    }
    this.subs = [];
  }
}
