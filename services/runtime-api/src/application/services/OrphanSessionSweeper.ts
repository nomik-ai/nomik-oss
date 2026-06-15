// 🟢 APPLICATION LAYER — Orphan session sweeper.
//
// Reality alignment between sandbox.sandbox_sessions and Docker. Runtime-api
// crash / restart / SIGKILL can leave the session row in `status='active'`
// while its container is gone (Docker daemon doesn't notify the process that
// exited; the row is stale until the next Start request stumbles over it).
//
// Today's symptom: console-web shows the agent as "Active" — the agents-api
// row has runtime_session_id pointing here — but `docker ps` is empty. The
// UI is honest about its data model (PG status), it's just lying about what's
// actually running. The fix is to keep PG in sync with Docker, not to teach
// the UI more places to check.
//
// Sweep contract:
//   - Find every sandbox session with `status IN ('connecting','active')`.
//   - For each, ask Docker via `isContainerRunning(containerId)` whether the
//     container actually exists. Source of truth: docker daemon, NOT PG.
//   - If the container is gone, transition the session to `terminated` via
//     the existing session entity + repo.update path. The downstream
//     `StuckAgentReconciler` in workspaces-api then sees the stale linkage
//     and re-fires the agent's start (cleanly, via /stop+/start).
//
// Fail-CLOSED on Docker errors: any inspect failure → skip the session
// (treat as "container *might* still exist"). Better to leave a stale row one
// more cycle than to wrongly terminate a live session because Docker had a
// transient blip. Per [[feedback-no-forced-tool-limits]] and operator
// override 2026-05-29.
//
// Cost: ~ O(active_sessions). At the time of writing, ≤ ~20 per workspace ·
// dozens of workspaces. A boot scan + a periodic 5-minute timer is bounded
// and cheap.

import type { Logger } from 'winston';
import { appEnv } from '../../infrastructure/config/environment';
import type { ContainerService } from '@domain/services/ContainerService';
import { captureException, withSuperuserClient } from '@nomik/platform';

export interface OrphanSessionSweeperOptions {
  /** Periodic sweep cadence in ms. Default 5 minutes. Boot-time sweep
   *  always fires regardless of this value. Set to 0 to disable the
   *  periodic timer (boot-only). */
  readonly intervalMs?: number;
}

export interface SweepResult {
  readonly checked: number;
  readonly terminated: number;
  readonly skipped: number;
  /** Orphan sandbox containers removed by the container→session reap pass. */
  readonly reaped: number;
}

/** A sandbox container younger than this is spared the orphan reap — it may be
 *  mid-provisioning (docker-created, session row not yet inserted). Generous
 *  because a real booting container's session is already 'connecting' (so it's
 *  in the keep set anyway); this only covers the sub-second create→insert gap. */
const ORPHAN_CONTAINER_GRACE_MS = 5 * 60 * 1000;

/** Minimal shapes the planner reasons over (subset of ActiveSessionRow /
 *  SandboxContainerRef) — keeps planTwinReap pure + trivially testable. */
export interface ReapSession { id: string; containerId: string | null; agentId: string | null; createdAtMs: number }
export interface ReapContainer { containerId: string; createdSec: number }
export interface TwinReapPlan {
  /** Duplicate active sessions to terminate (all but the newest per agent). */
  supersededSessionIds: string[];
  /** Sandbox containers to remove: orphans (no live session) + superseded twins,
   *  past the grace window. */
  reapContainerIds: string[];
  /** Containers within the grace window, left alone (mid-provisioning guard). */
  skippedYoung: number;
}

/** PURE decision for the twin/orphan reap (no IO) — unit-tested in
 *  orphan-twin-reap-test.ts so the dedup + grace logic can't silently regress.
 *
 *  (a) Per agent, keep the NEWEST active session; the rest are superseded
 *      duplicates (the twin-container cause: a recreate that didn't terminate
 *      the prior session).
 *  (b) The keep-set is the surviving sessions' containers. Any sandbox container
 *      not in the keep-set is reaped — covering BOTH a superseded twin AND a
 *      true orphan (container with no session) — unless it's younger than
 *      `graceMs` (the create→session-insert window). */
export function planTwinReap(
  sessions: ReadonlyArray<ReapSession>,
  sandboxes: ReadonlyArray<ReapContainer>,
  nowMs: number,
  graceMs: number,
): TwinReapPlan {
  const byAgent = new Map<string, ReapSession[]>();
  for (const s of sessions) {
    if (!s.agentId) continue;
    const g = byAgent.get(s.agentId);
    if (g) g.push(s); else byAgent.set(s.agentId, [s]);
  }
  const superseded = new Set<string>();
  for (const group of byAgent.values()) {
    if (group.length <= 1) continue;
    const newestFirst = [...group].sort((a, b) => b.createdAtMs - a.createdAtMs);
    for (const old of newestFirst.slice(1)) superseded.add(old.id);
  }
  const keep = new Set(
    sessions.filter((s) => !superseded.has(s.id)).map((s) => s.containerId).filter((id): id is string => !!id),
  );
  const reapContainerIds: string[] = [];
  let skippedYoung = 0;
  for (const c of sandboxes) {
    if (keep.has(c.containerId)) continue;
    if (c.createdSec > 0 && nowMs - c.createdSec * 1000 < graceMs) { skippedYoung++; continue; }
    reapContainerIds.push(c.containerId);
  }
  return { supersededSessionIds: [...superseded], reapContainerIds, skippedYoung };
}

/** Row shape — id+container for the liveness check, agent+createdAt to dedupe
 *  duplicate active sessions (the twin-container case). */
interface ActiveSessionRow {
  readonly id: string;
  readonly containerId: string | null;
  readonly agentId: string | null;
  readonly createdAtMs: number;
}

export class OrphanSessionSweeper {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private readonly intervalMs: number;

  constructor(
    private readonly containers: ContainerService,
    private readonly logger: Logger,
    options: OrphanSessionSweeperOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 5 * 60 * 1000;
  }

  /** Cross-tenant fetch via the superuser pool. `sandbox.sandbox_sessions`
   *  is FORCE-RLS'd so a global-scope query as the app role returns 0 rows
   *  without an `app.current_workspace` bind — same blind-spot the
   *  `StuckAgentReconciler` in workspaces-api works around. */
  private async findActiveSessions(): Promise<ActiveSessionRow[]> {
    const rows = await withSuperuserClient(async (c) => {
      const r = await c.query<{ id: string; container_id: string | null; agent_id: string | null; created_at: string }>(
        `SELECT id::text AS id, container_id, agent_id::text AS agent_id, created_at
           FROM sandbox.sandbox_sessions
          WHERE status IN ('connecting', 'active')`,
      );
      return r.rows;
    });
    if (rows === null) {
      this.logger.warn('orphan-session sweeper: SUPERUSER_DATABASE_URL unset — sweeper degraded to no-op. Set it in runtime-api/.env to enable cross-tenant scan.');
      return [];
    }
    return rows.map((r) => ({
      id: r.id,
      containerId: r.container_id,
      agentId: r.agent_id,
      createdAtMs: r.created_at ? Date.parse(r.created_at) : 0,
    }));
  }

  /** Mark a session terminated via the superuser pool. Same RLS-bypass
   *  rationale as the read path. */
  private async markTerminated(sessionId: string): Promise<void> {
    await withSuperuserClient(async (c) => {
      await c.query(
        `UPDATE sandbox.sandbox_sessions
            SET status = 'terminated', updated_at = now()
          WHERE id = $1::uuid AND status IN ('connecting', 'active')`,
        [sessionId],
      );
    });
  }

  /** Single cross-tenant sweep. Concurrent invocations short-circuit on
   *  the in-flight flag so an overlapping boot + periodic don't race. */
  async sweepOnce(): Promise<SweepResult> {
    if (this.inFlight) {
      this.logger.debug('orphan-session sweeper: previous sweep still running, skipping');
      return { checked: 0, terminated: 0, skipped: 0, reaped: 0 };
    }
    this.inFlight = true;
    try {
      const sessions = await this.findActiveSessions();
      // NOTE: do NOT early-return on zero sessions — the orphan-container reap
      // below MUST still run (zero active sessions but lingering containers is
      // exactly the post-mass-recreate state). The session→container loop simply
      // no-ops over an empty list.

      let terminated = 0;
      let skipped = 0;
      for (const session of sessions) {
        if (!session.containerId) {
          // Session without a container id is mid-provisioning (between
          // sandbox-row insert and container start). Leave alone.
          skipped++;
          continue;
        }
        let alive: boolean;
        try {
          alive = await this.containers.isContainerRunning(session.containerId);
        } catch (err) {
          // Fail-CLOSED: a Docker error means we DON'T know whether the
          // container is alive; leave the session in its current state and
          // try again next cycle.
          this.logger.warn('orphan-session sweeper: docker probe failed, skipping session', {
            sessionId: session.id,
            containerId: session.containerId,
            err: err instanceof Error ? err.message : String(err),
          });
          skipped++;
          continue;
        }
        if (alive) {
          continue;
        }
        // Container is genuinely gone. Flip the session row to terminated so
        // the downstream `StuckAgentReconciler` in workspaces-api sees the
        // broken linkage and re-fires the agent's start.
        try {
          await this.markTerminated(session.id);
          terminated++;
          this.logger.info('orphan-session sweeper: session terminated', {
            sessionId: session.id,
            containerId: session.containerId,
          });
        } catch (err) {
          this.logger.warn('orphan-session sweeper: termination write failed', {
            sessionId: session.id,
            err: err instanceof Error ? err.message : String(err),
          });
          // Sentry fingerprint so a write-storm during a PG flap clusters
          // into ONE issue instead of N per session.
          captureException(err instanceof Error ? err : new Error(String(err)), {
            tags: { layer: 'orphan-session-sweeper', op: 'session-update' },
            fingerprint: ['orphan-session-update-error', err instanceof Error ? err.name : 'unknown'],
            extra: { sessionId: session.id, containerId: session.containerId ?? undefined },
          });
          skipped++;
        }
      }
      // TWIN-CONTAINER reap. Two distinct causes, both handled here:
      //   (a) DUPLICATE ACTIVE SESSIONS — a recreate/session-create that didn't
      //       terminate the agent's prior session, so the agent has 2 active
      //       sessions + 2 containers (the observed dev case). Keep the NEWEST
      //       per agent; mark the older sessions terminated.
      //   (b) ORPHAN CONTAINER — a sandbox container NO connecting/active session
      //       references (recreate whose removeContainer silently failed, crashed
      //       handoff). The session→container pass above can't see it.
      // After (a) flips the superseded rows, the keep-set = the surviving
      // sessions' containers; every other sandbox container past the grace window
      // is reaped — covering both.
      let reaped = 0;
      try {
        const sandboxes = await this.containers.listSandboxContainers();
        const plan = planTwinReap(sessions, sandboxes, Date.now(), ORPHAN_CONTAINER_GRACE_MS);
        skipped += plan.skippedYoung;
        // (a) Flip the superseded duplicate-session rows.
        for (const sid of plan.supersededSessionIds) {
          await this.markTerminated(sid).catch(() => {});
          this.logger.info('orphan-session sweeper: superseded duplicate active session', { sessionId: sid });
        }
        // (b) Remove the orphan / superseded-twin containers.
        const metaById = new Map(sandboxes.map((c) => [c.containerId, c]));
        for (const cid of plan.reapContainerIds) {
          try {
            await this.containers.removeContainer(cid, true);
            reaped++;
            const m = metaById.get(cid);
            this.logger.info('orphan-session sweeper: reaped twin/orphan sandbox container', {
              containerId: cid, agentId: m?.agentId, sandboxId: m?.sandboxId,
            });
          } catch (err) {
            this.logger.warn('orphan-session sweeper: container reap failed', {
              containerId: cid, err: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } catch (err) {
        // listSandboxContainers failed (docker flap) — skip the reap, retry next cycle.
        this.logger.warn('orphan-session sweeper: sandbox-container listing failed, skipping reap', {
          err: err instanceof Error ? err.message : String(err),
        });
      }

      // BROWSER-CONTROL: reap orphaned browser-unit sidecars whose in-process TTL lease
      // was lost (e.g. a runtime-api restart) — a decrypted browser profile must not
      // linger past its lease. Age-based: anything older than the max lease is orphaned.
      if (this.containers.reapStaleBrowserUnits) {
        const maxAgeMs = appEnv.browserUnit.maxAgeMs;
        await this.containers.reapStaleBrowserUnits(maxAgeMs).catch((err) =>
          this.logger.warn('orphan-session sweeper: browser-unit reap failed', {
            err: err instanceof Error ? err.message : String(err),
          }));
      }

      this.logger.info('orphan-session sweeper: sweep complete', {
        checked: sessions.length, terminated, skipped, reaped,
      });
      return { checked: sessions.length, terminated, skipped, reaped };
    } finally {
      this.inFlight = false;
    }
  }

  start(): void {
    if (this.timer) return;
    void this.sweepOnce().catch((err) =>
      this.logger.error('orphan-session sweeper: boot sweep failed', {
        err: err instanceof Error ? err.message : String(err),
      }),
    );
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.sweepOnce().catch((err) =>
          this.logger.error('orphan-session sweeper: periodic sweep failed', {
            err: err instanceof Error ? err.message : String(err),
          }),
        );
      }, this.intervalMs);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
