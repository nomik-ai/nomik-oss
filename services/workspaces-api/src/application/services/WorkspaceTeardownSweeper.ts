// 🟢 APPLICATION LAYER — Workspace teardown sweeper (full surface).
//
// Periodic + boot-time reconciliation between Postgres (`workspace.workspaces`)
// and every state plane the workspace touches at runtime:
//
//   1. Docker tenant network    — `tenant-<workspaceId>`
//   2. Docker sandbox containers — labeled with `agentworkspace.workspace-id`
//   3. NATS account JWT          — file `/data/jwt/<accountPubkey>.jwt`
//   4. NATS JetStream data       — dir `/data/jetstream/<accountPubkey>/`
//
// "Orphan" = the underlying resource exists but its workspace row is gone
// from `workspace.workspaces` (or, for NATS, the account pubkey is no longer
// referenced anywhere in PG).
//
// Why a sweeper rather than fixing the delete path? Two reasons:
//   - The normal soft-delete path (D49) intentionally KEEPS the workspace row
//     (`is_archived=true`) so the resource state should also persist.
//   - Real orphans come from out-of-band wipes: `full-reset.sh`,
//     `docker compose down -v`, manual DB cleanups, GDPR erases that race
//     past the inline eraser. Those bypass any delete-path hook by design.
//
// The sweeper does NOT race the normal lifecycle: it only acts on workspaces
// that have ZERO trace in PG (no soft-archived row either). If a row exists
// in any state, the sweeper leaves the workspace's state alone.
//
// Each sub-sweep is independent. One failing (e.g. dockerode missing on a
// CI host) does not abort the others. Fail-CLOSED on errors: probe failures
// log + skip rather than mark a possibly-live resource for deletion.
//
// 2026-05-29 (today's slowdown class). The morning's UI freeze was a
// stale `.deleted` JWT marker + leftover `/data/jetstream/<acc>` directory
// for a workspace that PG no longer knew about. NATS healthchecks were
// timing out every 12s trying to resolve the dead account. This sweeper
// closes that class at the source.

import type { Logger } from 'winston';
import {
  encodeDeleteRequest,
  generateUser,
  publicKeyFromSeed,
  systemClaimsUserPermissions,
  natsConnectionDefaults,
  withSuperuserClient,
  captureException,
  redactBody,
} from '@nomik/platform';
import { connect, credsAuthenticator, StringCodec, type NatsConnection } from 'nats';
import { appEnv, liveEnv } from '../../infrastructure/config/environment';

export interface WorkspaceTeardownSweeperOptions {
  /** Periodic cadence (ms). Default 5 minutes. Boot sweep always fires.
   *  Set 0 to disable the periodic timer. */
  readonly intervalMs?: number;
  /** Per-sweep cap so a sudden mass-delete doesn't queue thousands of
   *  Docker/NATS calls. Applied per sub-sweep independently. Default 50. */
  readonly batchSize?: number;
  /** NATS broker URL the eraser publishes the delete claim to. */
  readonly natsServers?: string;
  /** NATS monitoring base URL (`http://<host>:8222`) used to enumerate known
   *  account pubkeys socket-free via `/accountz`. Defaults to NATS_MONITOR_URL,
   *  else derived from `natsServers` host on :8222. */
  readonly natsMonitorUrl?: string;
  /** Operator NKey seed (`SO…`); signs the delete claim. Required for
   *  NATS account drop. Without it, that sub-sweep is a no-op. */
  readonly operatorSeed?: string;
  /** System-account NKey seed (`SA…`); used to mint the user that publishes
   *  on `$SYS.REQ.CLAIMS.DELETE`. Required for NATS account drop. */
  readonly systemAccountSeed?: string;
  /** Container name of the NATS broker (for `docker exec` to clean up
   *  orphan JetStream directories). Default `agent-v2-nats`. */
  readonly natsContainerName?: string;
  /** Grace window (ms) before a SOFT-ARCHIVED workspace's NATS account JWT +
   *  JetStream streams become reapable. Archive is reversible via the admin
   *  `/unarchive` route, so a recently-archived workspace keeps its broker
   *  footprint intact for this long; only once it has been archived LONGER
   *  than the grace do the NATS/JetStream sub-sweeps treat its account as an
   *  orphan. Sandboxes are reaped immediately regardless (an archived
   *  workspace can't mint creds, so its containers restart-loop). Default
   *  30 min. Env: NATS_ARCHIVE_RETENTION_MS. Set lower on QA boxes that churn
   *  ephemeral workspaces; raise it if you rely on a long unarchive window. */
  readonly archiveRetentionMs?: number;
  /** Log a WARN when the broker's total JetStream stream count exceeds this.
   *  CPU + boot-recovery time — not disk (`max_file_store` is effectively
   *  unbounded per nats.conf) — is the real ceiling now (INCIDENT-2026-06-02:
   *  4767 streams for 18 active workspaces pegged the broker), so make
   *  stream-count growth visible before it melts the broker. 0 disables the
   *  check. Default 1000. Env: NATS_STREAM_COUNT_WARN. */
  readonly streamCountWarnThreshold?: number;
}

export interface SweepResult {
  readonly networks: { checked: number; removed: number; skipped: number };
  readonly sandboxes: { checked: number; removed: number; skipped: number };
  readonly natsAccounts: { checked: number; removed: number; skipped: number };
  readonly jsData: { checked: number; removed: number; skipped: number };
}

export class WorkspaceTeardownSweeper {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  /** Account pubkeys this sweeper has already successfully CLAIMS.DELETE'd this
   *  process lifetime. A NATS account-resolver in `full` mode renames the JWT
   *  to `<pk>.jwt.deleted` on delete but KEEPS the account in its in-memory map
   *  — so `/accountz` (the orphan source) lists it until the broker restarts.
   *  Without this guard the sub-sweep re-issues CLAIMS.DELETE for the same
   *  already-dead account every cycle forever (dev 2026-06-08: an archived
   *  workspace's account re-"deleted" every 5 min indefinitely). Pruned each
   *  pass against the live broker list, so it stays bounded and self-clears
   *  once the broker finally drops the account. */
  private readonly reapedAccounts = new Set<string>();
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly natsServers: string;
  private readonly natsMonitorUrl: string;
  private readonly operatorSeed: string | undefined;
  private readonly systemAccountSeed: string | undefined;
  private readonly natsContainerName: string;
  private readonly archiveRetentionMs: number;
  private readonly streamCountWarnThreshold: number;

  constructor(
    private readonly logger: Logger,
    options: WorkspaceTeardownSweeperOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 5 * 60 * 1000;
    this.batchSize = options.batchSize ?? 50;
    // The container injects appConfig.nats.url; the literal is a test-only fallback.
    this.natsServers = options.natsServers ?? 'nats://localhost:4222';
    this.natsMonitorUrl = (options.natsMonitorUrl ?? appEnv.nats.monitorUrl ?? deriveMonitorUrl(this.natsServers)).replace(/\/$/, '');
    this.operatorSeed = options.operatorSeed ?? liveEnv.natsOperatorSeed();
    this.systemAccountSeed = options.systemAccountSeed ?? appEnv.nats.sysAccountSeed;
    this.natsContainerName = options.natsContainerName ?? appEnv.nats.containerName;
    this.archiveRetentionMs = options.archiveRetentionMs ?? appEnv.nats.archiveRetentionMs;
    this.streamCountWarnThreshold = options.streamCountWarnThreshold ?? appEnv.nats.streamCountWarn;
  }

  /** Single global sweep. Concurrent invocations short-circuit on the
   *  in-flight flag. */
  async sweepOnce(): Promise<SweepResult> {
    const empty: SweepResult = {
      networks: { checked: 0, removed: 0, skipped: 0 },
      sandboxes: { checked: 0, removed: 0, skipped: 0 },
      natsAccounts: { checked: 0, removed: 0, skipped: 0 },
      jsData: { checked: 0, removed: 0, skipped: 0 },
    };
    if (this.inFlight) {
      this.logger.debug('teardown sweeper: previous sweep still running, skipping');
      return empty;
    }
    this.inFlight = true;
    try {
      const live = await this.fetchLiveSets();
      if (live === null) {
        this.logger.warn('teardown sweeper: SUPERUSER_DATABASE_URL unset — sweeper degraded to no-op');
        return empty;
      }
      const networks = await this.sweepDockerNetworks(live.workspaceIds);
      const sandboxes = await this.sweepDockerSandboxes(live.activeWorkspaceIds, live.sandboxToWorkspace);
      // NATS + JetStream sub-sweeps reap orphans = accounts NOT in the
      // retention-protected set (gone-row OR archived-beyond-grace). Using
      // protectedAccountPubkeys rather than the all-rows accountPubkeys is what
      // lets soft-archived workspaces finally be reclaimed (INCIDENT-2026-06-02:
      // archived rows were treated as live forever → unbounded JetStream leak),
      // while still honouring the /unarchive grace window.
      const natsAccounts = await this.sweepNatsAccounts(live.protectedAccountPubkeys);
      const jsData = await this.sweepJetStreamData(live.protectedAccountPubkeys);
      const result: SweepResult = { networks, sandboxes, natsAccounts, jsData };
      this.logger.info('teardown sweeper: sweep complete', result);
      await this.warnOnStreamBloat();
      return result;
    } finally {
      this.inFlight = false;
    }
  }

  start(): void {
    if (this.timer) return;
    void this.sweepOnce().catch((err) =>
      this.logger.error('teardown sweeper: boot sweep failed', {
        err: err instanceof Error ? err.message : String(err),
      }),
    );
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.sweepOnce().catch((err) =>
          this.logger.error('teardown sweeper: periodic sweep failed', {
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

  // ─────────────────────────────────────────────────────────────────────────
  // Live set fetch — single read, two consumers.
  // ─────────────────────────────────────────────────────────────────────────
  private async fetchLiveSets(): Promise<{
    workspaceIds: Set<string>;
    activeWorkspaceIds: Set<string>;
    accountPubkeys: Set<string>;
    protectedAccountPubkeys: Set<string>;
    sandboxToWorkspace: Map<string, string>;
  } | null> {
    return await withSuperuserClient(async (c) => {
      // `archived_age_secs` = seconds since the row was last archived. Computed in
      // SQL (timezone-safe) off `updated_at`: the only writers that touch an
      // archived row are the /archive + /unarchive routes (both stamp NOW()), and
      // archived workspaces refuse all other ops (D49), so for an archived row
      // updated_at == its archive time. NULL/non-archived rows report 0.
      const ws = await c.query<{ id: string; nats_account_public_key: string | null; is_archived: boolean; archived_age_secs: number }>(
        `SELECT id::text AS id,
                nats_account_public_key,
                is_archived,
                CASE WHEN is_archived
                     THEN EXTRACT(EPOCH FROM (NOW() - updated_at))::float8
                     ELSE 0 END AS archived_age_secs
         FROM workspace.workspaces`,
      );
      const workspaceIds = new Set<string>();
      const activeWorkspaceIds = new Set<string>();
      const accountPubkeys = new Set<string>();
      // Accounts the NATS/JetStream sub-sweeps MUST NOT reap: every non-archived
      // workspace, PLUS workspaces archived more recently than the retention grace
      // (still reversible via /unarchive — reaping their account JWT + streams now
      // would break a restore). An account drops out of this set once it has been
      // archived longer than archiveRetentionMs → it becomes a reapable orphan.
      const protectedAccountPubkeys = new Set<string>();
      const retentionSecs = this.archiveRetentionMs / 1000;
      for (const row of ws.rows) {
        workspaceIds.add(row.id);
        // is_archived=true workspaces MUST NOT have running sandboxes — D49 soft-archive
        // contract says ops are refused. INCIDENT-2026-05-29: sandboxes for archived
        // workspaces were restart-looping because the SECURITY DEFINER fn refuses creds
        // but the container kept restarting via Docker's RestartPolicy. The sandbox
        // sub-sweep now uses activeWorkspaceIds so archived workspaces' containers are
        // treated as orphans and removed.
        if (!row.is_archived) activeWorkspaceIds.add(row.id);
        if (row.nats_account_public_key) {
          accountPubkeys.add(row.nats_account_public_key);
          if (!row.is_archived || row.archived_age_secs < retentionSecs) {
            protectedAccountPubkeys.add(row.nats_account_public_key);
          }
        }
      }
      // Container labels carry agentworkspace.sandbox-id but NOT agentworkspace.workspace-id
      // (DockerContainerService.ts:827-832 — pre-fix). Map sandbox-id → workspace-id via
      // sandbox.sandbox_sessions → agent.agents JOIN so the sandbox sub-sweep can identify
      // each container's owning workspace regardless of which label format it carries.
      const sb = await c.query<{ sandbox_id: string; workspace_id: string }>(
        `SELECT s.sandbox_id::text AS sandbox_id, a.workspace_id::text AS workspace_id
         FROM sandbox.sandbox_sessions s
         JOIN agent.agents a ON a.id = s.agent_id`,
      );
      const sandboxToWorkspace = new Map<string, string>();
      for (const row of sb.rows) sandboxToWorkspace.set(row.sandbox_id, row.workspace_id);
      return { workspaceIds, activeWorkspaceIds, accountPubkeys, protectedAccountPubkeys, sandboxToWorkspace };
    });
  }

  /** Re-read the PROTECTED account set (same predicate as fetchLiveSets) scoped
   *  to `candidates`, returning the subset NOT protected — i.e. the confirmed
   *  orphans safe to reap. Called immediately before a destructive NATS/JetStream
   *  delete to close a sweep-internal TOCTOU race: fetchLiveSets()'s snapshot is
   *  taken at sweep START, but the broker enumeration + deletes run ~30s later
   *  (after the network + sandbox sub-sweeps). During full-reset.sh the boot
   *  sweep's snapshot predates seed.mjs creating the workspaces while the
   *  broker already holds their freshly-pushed account JWTs → live accounts
   *  looked like orphans and were CLAIMS.DELETE'd, dead-fleeting the whole box
   *  (INCIDENT-2026-06-02: auth-violation → stream-not-found crash-loop). Returns
   *  [] when SUPERUSER_DATABASE_URL is unset (never reap unconfirmed). Archive-
   *  grace preserved: an account whose workspace is archived BEYOND the grace
   *  window stays UNprotected here → still reapable (test T8). */
  private async confirmOrphans(candidates: string[]): Promise<string[]> {
    if (candidates.length === 0) return [];
    const retentionSecs = this.archiveRetentionMs / 1000;
    const res = await withSuperuserClient((c) =>
      c.query<{ nats_account_public_key: string }>(
        `SELECT nats_account_public_key
           FROM workspace.workspaces
          WHERE nats_account_public_key = ANY($1::text[])
            AND (is_archived = false
                 OR EXTRACT(EPOCH FROM (NOW() - updated_at)) < $2)`,
        [candidates, retentionSecs],
      ),
    );
    if (res === null) return []; // superuser unset → don't reap unconfirmed
    const stillProtected = new Set(res.rows.map((r) => r.nats_account_public_key));
    return candidates.filter((pk) => !stillProtected.has(pk));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Sub-sweep 1: orphan tenant Docker networks.
  // ─────────────────────────────────────────────────────────────────────────
  private async sweepDockerNetworks(liveWorkspaceIds: Set<string>): Promise<{ checked: number; removed: number; skipped: number }> {
    let docker: any;
    try {
      docker = this.dockerodeLazy();
      if (!docker) return { checked: 0, removed: 0, skipped: 0 };
    } catch (err) {
      this.logger.warn('teardown sweeper: dockerode unavailable, networks sub-sweep skipped', {
        err: err instanceof Error ? err.message : String(err),
      });
      return { checked: 0, removed: 0, skipped: 0 };
    }
    let nets: Array<{ Name: string }>;
    try {
      nets = await docker.listNetworks();
    } catch (err) {
      this.logger.warn('teardown sweeper: docker listNetworks failed, networks sub-sweep skipped', {
        err: err instanceof Error ? err.message : String(err),
      });
      return { checked: 0, removed: 0, skipped: 0 };
    }
    const orphans = nets
      .filter((n) => n.Name.startsWith('tenant-'))
      .map((n) => ({ name: n.Name, wsId: n.Name.slice('tenant-'.length) }))
      .filter((x) => !liveWorkspaceIds.has(x.wsId))
      .slice(0, this.batchSize);
    let removed = 0;
    let skipped = 0;
    for (const o of orphans) {
      try {
        const net = docker.getNetwork(o.name);
        // Disconnect hub services first so the remove doesn't 409 on
        // "network has active endpoints". Reuses WorkspaceNetworkEraser's
        // hub list — kept inline so this sweeper has no dep on the
        // GDPR-flow eraser.
        const inspect: any = await net.inspect();
        const conns = inspect?.Containers ?? {};
        for (const cid of Object.keys(conns)) {
          // The workspace is NOT live (filtered above), so a container still attached to its tenant
          // network is a definitive ORPHAN — a failed/raced teardown whose sandbox_sessions row is
          // already gone, so the sandbox sub-sweep (which attributes via the sandbox_sessions→agents
          // JOIN) can't map it and skips it forever, leaving this network un-removable (it 409s on
          // "active endpoints" every cycle). The network NAME is the authoritative attribution the
          // JOIN lost: FORCE-REMOVE the orphan container so its endpoint is gone for good — a plain
          // disconnect races the runtime reconciler re-attaching a re-spawn — then disconnect any
          // dangling endpoint, then the network removes cleanly.
          await docker.getContainer(cid).remove({ force: true }).catch(() => {});
          await net.disconnect({ Container: cid, Force: true }).catch(() => {});
        }
        await net.remove();
        removed++;
        this.logger.info('teardown sweeper: orphan tenant network removed', { network: o.name, workspaceId: o.wsId });
      } catch (err) {
        this.logger.warn('teardown sweeper: network remove failed', {
          network: o.name,
          err: err instanceof Error ? err.message : String(err),
        });
        skipped++;
        captureException(err instanceof Error ? err : new Error(String(err)), {
          tags: { layer: 'teardown-sweeper', op: 'network-remove' },
          fingerprint: ['teardown-sweeper-network', err instanceof Error ? err.name : 'unknown'],
          extra: { network: o.name },
        });
      }
    }
    return { checked: orphans.length, removed, skipped };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Sub-sweep 2: orphan sandbox containers.
  //
  // Definition of "orphan" (INCIDENT-2026-05-29): a sandbox container whose workspace
  // does NOT appear in `activeWorkspaceIds` — i.e. either (a) the workspace row is
  // gone, or (b) the workspace is soft-archived (`is_archived=true`). Both are cause
  // to remove the container — archived workspaces can't mint NATS creds, so their
  // sandboxes restart-loop forever ("Workspace X has no NATS account on file").
  //
  // Container → workspace resolution: prefer the new `agentworkspace.workspace-id`
  // label (DockerContainerService.ts adds it post-INCIDENT); fall back to the long-
  // standing `agentworkspace.sandbox-id` label looked up in the DB-derived map. A
  // container with neither identifier is skipped, not removed (defense against
  // accidentally killing non-sandbox dev containers that happened to match `sandbox-*`).
  // ─────────────────────────────────────────────────────────────────────────
  private async sweepDockerSandboxes(
    activeWorkspaceIds: Set<string>,
    sandboxToWorkspace: Map<string, string>,
  ): Promise<{ checked: number; removed: number; skipped: number }> {
    let docker: any;
    try {
      docker = this.dockerodeLazy();
      if (!docker) return { checked: 0, removed: 0, skipped: 0 };
    } catch {
      return { checked: 0, removed: 0, skipped: 0 };
    }
    let containers: Array<{ Id: string; Names: string[]; Labels?: Record<string, string> }>;
    try {
      containers = await docker.listContainers({ all: true, filters: { name: ['sandbox-'] } });
    } catch (err) {
      this.logger.warn('teardown sweeper: docker listContainers failed, sandboxes sub-sweep skipped', {
        err: err instanceof Error ? err.message : String(err),
      });
      return { checked: 0, removed: 0, skipped: 0 };
    }
    const orphans = containers
      .map((c) => {
        const labels = c.Labels ?? {};
        const labelWsId = labels['agentworkspace.workspace-id'];
        const sandboxId = labels['agentworkspace.sandbox-id'];
        const wsId = (typeof labelWsId === 'string' && labelWsId.length > 0)
          ? labelWsId
          : (sandboxId ? sandboxToWorkspace.get(sandboxId) : undefined);
        return { id: c.Id, name: c.Names?.[0]?.replace(/^\//, '') ?? '', wsId };
      })
      .filter((c): c is { id: string; name: string; wsId: string } =>
        typeof c.wsId === 'string' && c.wsId.length > 0 && !activeWorkspaceIds.has(c.wsId),
      )
      .slice(0, this.batchSize);
    let removed = 0;
    let skipped = 0;
    for (const o of orphans) {
      try {
        const container = docker.getContainer(o.id);
        await container.remove({ force: true }).catch(async (err: any) => {
          // Already gone — 404. Tolerate.
          if (err?.statusCode === 404) return;
          throw err;
        });
        removed++;
        this.logger.info('teardown sweeper: orphan sandbox container removed', { container: o.name, workspaceId: o.wsId });
      } catch (err) {
        this.logger.warn('teardown sweeper: sandbox remove failed', {
          container: o.name,
          err: err instanceof Error ? err.message : String(err),
        });
        skipped++;
      }
    }
    return { checked: orphans.length, removed, skipped };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Sub-sweep 3: orphan NATS account JWTs.
  // ─────────────────────────────────────────────────────────────────────────
  private async sweepNatsAccounts(liveAccountPubkeys: Set<string>): Promise<{ checked: number; removed: number; skipped: number }> {
    if (!this.operatorSeed || !this.systemAccountSeed) {
      this.logger.debug('teardown sweeper: NATS_OPERATOR_SEED or NATS_SYS_ACCOUNT_SEED unset, accounts sub-sweep skipped');
      return { checked: 0, removed: 0, skipped: 0 };
    }
    const pubkeys = await this.listKnownAccountPubkeys();
    if (pubkeys === null) return { checked: 0, removed: 0, skipped: 0 };
    // Prune the already-reaped set against the live broker list: once the broker
    // restarts it drops the deleted account from /accountz, so the guard self-
    // clears and never grows stale.
    const brokerSet = new Set(pubkeys);
    for (const pk of this.reapedAccounts) if (!brokerSet.has(pk)) this.reapedAccounts.delete(pk);
    // Orphan = a broker account NOT in the protected set AND not one we already
    // deleted this lifetime (the broker keeps deleted accounts in /accountz until
    // restart — re-deleting them every cycle is the churn this guard kills).
    const orphans = pubkeys
      .filter((pk) => !liveAccountPubkeys.has(pk) && !this.reapedAccounts.has(pk))
      .slice(0, this.batchSize);
    if (orphans.length === 0) return { checked: pubkeys.length, removed: 0, skipped: 0 };

    // Defensive: never try to delete the SYS account itself. Derive its
    // pubkey from the SYS seed (which we already require for $SYS.REQ.CLAIMS.DELETE
    // anyway, so this branch has no extra config cost).
    let sysAccountPubkey: string | null = null;
    try {
      sysAccountPubkey = publicKeyFromSeed(this.systemAccountSeed);
    } catch {
      // Bad/short seed — conservatively skip the whole batch so we never nuke
      // SYS by accident.
      this.logger.warn('teardown sweeper: NATS_SYS_ACCOUNT_SEED invalid, accounts sub-sweep skipped');
      return { checked: pubkeys.length, removed: 0, skipped: orphans.length };
    }
    const safeOrphans = orphans.filter((pk) => pk !== sysAccountPubkey);
    if (safeOrphans.length === 0) {
      // Only the SYS pubkey was in the orphan set — nothing safe to delete.
      // Treat the SYS-filter drop as a defensive skip rather than an error.
      return { checked: pubkeys.length, removed: 0, skipped: orphans.length };
    }

    // TOCTOU guard (INCIDENT-2026-06-02): re-validate against a FRESH protected-set
    // read before the destructive delete. The protected snapshot from fetchLiveSets()
    // was taken at sweep start, before the slow network/sandbox sub-sweeps + this
    // broker read — during full-reset.sh that predates seed creating the workspaces,
    // so freshly-created live accounts would otherwise be reaped here.
    const confirmedOrphans = await this.confirmOrphans(safeOrphans);
    if (confirmedOrphans.length === 0) {
      return { checked: pubkeys.length, removed: 0, skipped: safeOrphans.length };
    }

    let nc: NatsConnection | undefined;
    let removed = 0;
    let skipped = 0;
    try {
      const sysUser = await generateUser(this.systemAccountSeed, `teardown-sweeper`, {
        name: 'teardown-sweeper',
        permissions: systemClaimsUserPermissions(),
      });
      nc = await connect({
        ...natsConnectionDefaults(),
        servers: this.natsServers,
        name: 'workspace-teardown-sweeper',
        authenticator: credsAuthenticator(new TextEncoder().encode(sysUser.creds)),
        timeout: 5000,
      });
      const sc = StringCodec();
      // The operator-signed delete claim addresses ALL orphan accounts in one
      // request — encodeDeleteRequest takes a list.
      const claim = await encodeDeleteRequest(this.operatorSeed, confirmedOrphans);
      try {
        const reply = await nc.request('$SYS.REQ.CLAIMS.DELETE', sc.encode(claim), { timeout: 5000 });
        const body = sc.decode(reply.data);
        // Broker replies `{ data: { code: 200, ... } }` on success. Treat any
        // non-200 as a partial failure — log + skip rather than retry.
        const parsed = safeJson(body);
        const code = parsed?.code ?? parsed?.data?.code;
        if (code === 200) {
          removed = confirmedOrphans.length;
          // Record the deletion so the next sweep doesn't re-issue CLAIMS.DELETE
          // for these accounts while the broker still lists them in /accountz.
          confirmedOrphans.forEach((pk) => this.reapedAccounts.add(pk));
          this.logger.info('teardown sweeper: orphan NATS accounts deleted', { count: removed });
        } else {
          this.logger.warn('teardown sweeper: $SYS.REQ.CLAIMS.DELETE rejected', { bodySnippet: redactBody(body, 300) });
          skipped = confirmedOrphans.length;
        }
      } catch (err) {
        this.logger.warn('teardown sweeper: $SYS.REQ.CLAIMS.DELETE failed', {
          err: err instanceof Error ? err.message : String(err),
        });
        skipped = confirmedOrphans.length;
      }
    } catch (err) {
      this.logger.warn('teardown sweeper: NATS connect for SYS-account user failed', {
        err: err instanceof Error ? err.message : String(err),
      });
      skipped = confirmedOrphans.length;
    } finally {
      if (nc) await nc.drain().catch(() => undefined);
    }
    return { checked: pubkeys.length, removed, skipped };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Sub-sweep 4: orphan JetStream account directories.
  // ─────────────────────────────────────────────────────────────────────────
  private async sweepJetStreamData(liveAccountPubkeys: Set<string>): Promise<{ checked: number; removed: number; skipped: number }> {
    const dirs = await this.execInNatsContainer(['sh', '-c', 'ls /data/jetstream 2>/dev/null']);
    if (dirs === null) return { checked: 0, removed: 0, skipped: 0 };
    const accountDirs = dirs.split('\n').map((l) => l.trim()).filter(Boolean);
    // SYS account pubkey is excluded even though `/data/jetstream/<sys>` is
    // unlikely to exist (SYS doesn't typically own streams) — guards against
    // future misconfiguration. Same source of truth as sweepNatsAccounts.
    let sysAccountPubkey: string | null = null;
    if (this.systemAccountSeed) {
      try { sysAccountPubkey = publicKeyFromSeed(this.systemAccountSeed); } catch { /* skip filter — see below */ }
    }
    const orphans = accountDirs
      .filter((d) => !liveAccountPubkeys.has(d))
      .filter((d) => d !== sysAccountPubkey)
      .slice(0, this.batchSize);
    // Same TOCTOU guard as sweepNatsAccounts — re-validate against a fresh
    // protected-set read before rm -rf'ing an account's JetStream dir.
    const confirmedOrphans = await this.confirmOrphans(orphans);
    let removed = 0;
    let skipped = 0;
    for (const pk of confirmedOrphans) {
      try {
        // Strict path — `<pk>` is a hex+letters NATS pubkey (ed25519) so
        // shell metachars can't be smuggled in. Defensive `--` anyway.
        const out = await this.execInNatsContainer(['sh', '-c', `rm -rf -- /data/jetstream/${pk}`]);
        if (out === null) {
          skipped++;
          continue;
        }
        removed++;
        this.logger.info('teardown sweeper: orphan JetStream dir removed', { account: pk });
      } catch (err) {
        this.logger.warn('teardown sweeper: jetstream dir remove failed', {
          account: pk,
          err: err instanceof Error ? err.message : String(err),
        });
        skipped++;
      }
    }
    return { checked: accountDirs.length, removed, skipped };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Post-sweep: surface JetStream stream-count bloat.
  //
  // `max_file_store` is effectively unbounded (nats.conf), so disk is no longer
  // the ceiling — CPU + boot-recovery time is, and it's silent until the broker
  // melts (INCIDENT-2026-06-02: 4767 streams across 273 accounts for 18 active
  // workspaces pegged CPU at 91%, stalling the readloop + JetStream API and
  // flapping the healthcheck into a restart loop). A WARN here makes the leak
  // visible early. Read-only; failures are swallowed (never affects a sweep).
  // ─────────────────────────────────────────────────────────────────────────
  private async warnOnStreamBloat(): Promise<void> {
    if (this.streamCountWarnThreshold <= 0) return;
    try {
      const res = await fetch(`${this.natsMonitorUrl}/jsz`);
      if (!res.ok) return;
      const body = (await res.json()) as { streams?: number; consumers?: number; accounts?: number };
      const streams = body.streams ?? 0;
      if (streams > this.streamCountWarnThreshold) {
        this.logger.warn('teardown sweeper: JetStream stream count over threshold — broker bloat risk', {
          streams,
          consumers: body.consumers ?? 0,
          accounts: body.accounts ?? 0,
          threshold: this.streamCountWarnThreshold,
        });
      }
    } catch {
      /* monitoring port unreachable — non-fatal, skip the check this pass */
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers.
  // ─────────────────────────────────────────────────────────────────────────

  /** Lazily require dockerode so workspaces-api doesn't pin it as a direct
   *  dep. Matches the pattern in `WorkspaceNetworkEraser`. Returns null
   *  silently when dockerode isn't installed (CI / non-Docker hosts). */
  private dockerodeLazy(): any {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      // gate:missing-deps:ignore — dockerode is an intentional optional peer (see method header)
      const Docker = require('dockerode');
      const socket = liveEnv.dockerSocket();
      return new Docker(socket ? { socketPath: socket } : undefined);
    } catch {
      return null;
    }
  }

  /** Run `docker exec <natsContainer> <cmd…>` and return stdout. Returns
   *  null when the docker daemon / NATS container is unreachable — fail-CLOSED:
   *  the caller treats `null` as "skip this sub-sweep". */
  /** Enumerate every account pubkey the broker knows. Prefers the socket-free
   *  `/accountz` monitoring endpoint — REQUIRED on hosts where workspaces-api has
   *  no docker socket mounted (e.g. Coolify prod, where the hardcoded
   *  `agent-v2-nats` container-name exec silently no-ops and the whole NATS
   *  account sub-sweep dies, letting orphan accounts accumulate their JetStream
   *  reservations until the broker hits `insufficient storage resources` —
   *  INCIDENT-2026-05-29-NATS-BROKER-STORAGE-QUOTA-GAP + 2026-06-01 recurrence).
   *  Falls back to `ls /data/jwt` via docker exec (local dev with a mounted
   *  socket + the known container name). Returns null only when BOTH paths fail.
   *  `$G` (built-in global account) is never a candidate. */
  private async listKnownAccountPubkeys(): Promise<string[] | null> {
    try {
      const res = await fetch(`${this.natsMonitorUrl}/accountz`);
      if (res.ok) {
        const body = (await res.json()) as { accounts?: string[] };
        const accts = (body.accounts ?? []).filter((pk) => pk && pk !== '$G');
        if (accts.length > 0) return accts;
      }
    } catch {
      /* monitoring port unreachable — fall through to docker exec */
    }
    const jwtFiles = await this.execInNatsContainer(['sh', '-c', 'ls /data/jwt 2>/dev/null']);
    if (jwtFiles === null) return null;
    return jwtFiles
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.endsWith('.jwt'))
      .map((l) => l.slice(0, -'.jwt'.length))
      .filter((pk) => pk.length > 0 && pk !== '$G');
  }

  private async execInNatsContainer(cmd: string[]): Promise<string | null> {
    const docker = this.dockerodeLazy();
    if (!docker) return null;
    try {
      const container = docker.getContainer(this.natsContainerName);
      const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
      const stream = await exec.start({ Detach: false });
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        if (Buffer.isBuffer(chunk)) chunks.push(chunk);
      }
      // dockerode demuxes the multiplexed stream when given separate streams
      // — but with a single readable we get the multiplexed bytes prefixed
      // by 8-byte headers (stream-type + payload-length). Strip them.
      const demuxed = demuxDockerExec(Buffer.concat(chunks));
      return demuxed.toString('utf8');
    } catch (err) {
      this.logger.warn('teardown sweeper: docker exec on NATS container failed', {
        container: this.natsContainerName,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }
}

function safeJson(s: string): any {
  try { return JSON.parse(s); } catch { return null; }
}

/** Parse a non-negative integer env var, falling back when unset/blank/invalid.
 *  Unlike `parseInt(x) || fallback`, a legitimate `0` is preserved (lets
 *  NATS_ARCHIVE_RETENTION_MS=0 reap immediately and NATS_STREAM_COUNT_WARN=0
 *  disable the bloat check). */
/** Derive the NATS monitoring base (`http://<host>:8222`) from a `nats://host:4222`
 *  server URL so the account sub-sweep can enumerate accounts without a docker socket. */
function deriveMonitorUrl(natsServers: string): string {
  const first = natsServers.split(',')[0].trim();
  const host = first.replace(/^[a-z]+:\/\//i, '').split(':')[0].split('/')[0] || 'localhost';
  return `http://${host}:8222`;
}

/** Strip Docker's 8-byte stream-type/length headers from multiplexed exec output. */
function demuxDockerExec(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const length = buf.readUInt32BE(i + 4);
    const start = i + 8;
    const end = start + length;
    if (end > buf.length) break;
    parts.push(buf.subarray(start, end));
    i = end;
  }
  if (parts.length === 0) return buf;
  return Buffer.concat(parts);
}
