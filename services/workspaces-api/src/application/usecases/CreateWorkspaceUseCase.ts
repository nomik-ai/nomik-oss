// 🟢 APPLICATION LAYER - Create Workspace Use Case (Universal Architecture Standard)

import type { Logger } from 'winston';
import { ensureHumanPrincipal, type Database } from '@nomik/platform';
import type {
  WorkspaceRepository,
  WorkspaceCreateData,
  WorkspaceRow
} from '../../domain/repositories/WorkspaceRepository';
import type { OracleSeeder } from '@application/services/OracleSeeder';
import type { SkillSeeder } from '@application/services/SkillSeeder';
import type { WorkspaceGeneralChannel } from '@infrastructure/nats/WorkspaceGeneralChannel';
import type { OracleAutoStart } from '@infrastructure/http/OracleAutoStart';
import type { NatsAccountPusher } from '@infrastructure/nats/NatsAccountPusher';
import type { BuiltInWorkflowInstaller } from '@modules/workflows';

export interface CreateWorkspaceRequest {
  readonly name: string;
  readonly description?: string;
  readonly type?: string;
  // next-UX P1 spatial classifier: omit → 'team'. The personal-ensure path passes 'personal'.
  // The whole bootstrap arc (Oracle seed, #general, workflows, skills) is reused verbatim —
  // a personal space is just a workspace with kind='personal'.
  readonly kind?: string;
  readonly settings?: Record<string, unknown>;
  readonly visibility?: string;
}

/** Out-of-band caller context. Threaded from the controller so the use case
 *  can forward the owner's user JWT to agents-api's `/v1/agents/:id/start`
 *  for best-effort Nomik auto-start (the controller layer is the only place
 *  with the original request headers in scope). */
export interface CreateWorkspaceCallerContext {
  /** Original `Authorization: Bearer …` header from the workspace-create
   *  request. Forwarded verbatim — agents-api validates it the same way it
   *  validates every other user-facing call. */
  readonly userAuthorizationHeader?: string;
  /** Raw `Cookie` header from the workspace-create request. BFF (topology
   *  B2): under cookie-based session the browser never sends Authorization,
   *  so the auto-start path must forward the cookie header instead so
   *  agents-api's middleware finds `aw_at`. At least one of header/cookie
   *  is required to trigger auto-start. */
  readonly userCookieHeader?: string;
}

export interface CreateWorkspaceResult {
  readonly workspace: WorkspaceRow;
}

export class CreateWorkspaceUseCase {
  constructor(
    private readonly workspaceRepository: WorkspaceRepository,
    private readonly logger: Logger,
    private readonly oracleSeeder: OracleSeeder,
    private readonly db: Database,
    private readonly generalChannel: WorkspaceGeneralChannel,
    private readonly oracleAutoStart: OracleAutoStart,
    /** Optional — when wired, the freshly-minted NATS account JWT is pushed to
     *  the broker's full resolver after the bootstrap TX commits. Skipped in
     *  test paths that don't need the broker. */
    private readonly natsAccountPusher?: NatsAccountPusher,
    /** Optional — when wired (production path), every freshly-created
     *  workspace gets the built-in workflow set installed post-commit
     *  (feature-pipeline + connector-bundled templates). Best-effort:
     *  install failures log + don't unwind the workspace. */
    private readonly workflowInstaller?: BuiltInWorkflowInstaller,
    /** Optional — Phase E C5 hot-add hook. When wired, the new workspace's
     *  per-account bus + JetStream streams are attached to the pool right
     *  after the account JWT push so the inbound-webhook receiver +
     *  AutomationRunner + ConnectorActionBroker pick up firings without
     *  waiting for a process restart. Duck-typed so the use case stays
     *  decoupled from the EventsBusPool implementation. */
    private readonly eventsBusPool?: { attachWorkspaceById(workspaceId: string): Promise<unknown> },
    /** Optional — cost consumer hot-add hook. Same shape + rationale as
     *  eventsBusPool above: without this, a workspace created after the
     *  consumer's boot enumeration would have no subscriber for its
     *  cost.recorded.<wsId> messages until the next process restart, leaving
     *  the cost_event ledger silently empty for the workspace. Duck-typed so
     *  the use case stays decoupled from CostConsumer. */
    private readonly costConsumer?: { attachWorkspaceById(workspaceId: string): Promise<unknown> },
    /** Optional — when wired, every new workspace is seeded with the baseline skill
     *  catalog (@nomik/skills → packages/skills/catalog) post-commit, so the workspace's
     *  agents (and every training probe, which IS a workspace create) discover the team's
     *  proven procedures on-demand. Best-effort: a seed failure logs + does NOT unwind the
     *  workspace — skills are an enhancement, not the floor. */
    private readonly skillSeeder?: SkillSeeder,
    /** Optional — P3 board projector hot-add hook (same shape + rationale as costConsumer).
     *  Without it, a workspace created post-boot has no subscriber for its board.task.updated
     *  events and its board_task read-model stays empty until the next workspaces-api restart. */
    private readonly boardProjector?: { attachWorkspaceById(workspaceId: string): Promise<unknown> },
    /** Optional — gaps/12 A0: wakes the new workspace's Oracle to run the owner orientation
     *  (day-one is never blank). Emitted AFTER the skill seed so the baseline procedures exist
     *  when Nomik wakes. Fail-soft: absent or erroring, the create proceeds silently. */
    private readonly arrivalNotifier?: import('../services/MemberArrivalNotifier').MemberArrivalNotifier,
    /** Optional — P1-31 cross-service hot-add hook. When wired, runtime-api's CostCapHardSubscriber
     *  is told to subscribe the new workspace's cost.cap.hard.<wsId> subject post-commit, so the WS3
     *  hard cost cap is enforced immediately instead of only after the next runtime-api restart.
     *  Duck-typed (an HTTP client) + best-effort: a failure logs and is reconciled by runtime-api's
     *  boot enumeration; it does NOT unwind the workspace. */
    private readonly runtimeCapHard?: { attach(workspaceId: string): Promise<unknown> },
  ) {}

  async execute(
    data: CreateWorkspaceRequest,
    ownerId: string,
    caller: CreateWorkspaceCallerContext = {},
  ): Promise<CreateWorkspaceResult> {
    if (!data.name || !data.name.trim()) {
      throw new Error('Workspace name is required');
    }
    if (!ownerId) {
      throw new Error('User ID is required');
    }

    const workspaceData: WorkspaceCreateData = {
      name: data.name.trim(),
      description: data.description?.trim() || undefined,
      type: data.type || 'standard',
      kind: data.kind || 'team',
      ownerId,
      settings: data.settings || {},
      visibility: data.visibility || 'private'
    };

    // WS1 atomicity — the synchronous bootstrap arc runs in ONE PG transaction.
    // Either every row commits (workspace + owner membership + Nomik +
    // identity.principals mirror) or none of them do — no half-created
    // workspaces that the 007 backfill has to clean up later.
    //
    // Rethrows WORKSPACE_NAME_EXISTS (← DUPLICATE_KEY_ERROR) → controller 409.
    // A OracleSeeder failure here UNWINDS the workspace; the caller gets a 500
    // and can retry. This is the deliberate change from the prior best-effort
    // catch — the old "Oracle seed failed, 007 backfill will reconcile" path
    // shipped operator-confusing half-states.
    //
    // The NATS-account JWT mint stays inside repo.create (it's local crypto +
    // a PG column on workspace.workspaces). The broker PUSH lives outside the
    // TX (next block) so a broker outage never unwinds the row.
    const { workspace, oracleAgentId, accountJwt } = await this.db.transaction(async () => {
      const created = await this.workspaceRepository.create(workspaceData);
      const seed = await this.oracleSeeder.seed(created.workspace.id, ownerId);
      return {
        workspace: created.workspace,
        oracleAgentId: seed.agentId,
        accountJwt: created.accountJwt,
      };
    });
    this.logger.info('Workspace bootstrap committed', { id: workspace.id, ownerId, oracleAgentId });

    // ── Bounded broker steps ──────────────────────────────────────────────
    // Every post-commit broker step below is documented best-effort — but
    // "best-effort" must include BOUNDED: nats.js connect() under the
    // platform defaults (waitOnFirstConnect + infinite reconnects) never
    // SETTLES while the broker is unreachable, so a plain await hangs the
    // create response past the client's header timeout with the try/catch
    // never firing (lived: the WS9 billing CI job mints an operator seed
    // with no broker — POST /workspaces hung 300s and crashed the suite;
    // the same hang would hit production for the length of any NATS outage).
    // Race each step against a deadline: on timeout or error, warn with the
    // step's recovery story and move on. The losing promise is NOT
    // cancelled — the attach keeps retrying in the background and self-heals
    // if the broker comes back; only the HTTP response stops waiting on it.
    const BROKER_STEP_DEADLINE_MS = 10_000;
    const bounded = async (label: string, recovery: string, run: () => Promise<unknown>): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), BROKER_STEP_DEADLINE_MS);
      });
      try {
        const settled = run().then(() => 'done' as const);
        settled.catch(() => undefined); // a post-deadline rejection must not become an unhandledRejection
        if ((await Promise.race([settled, deadline])) === 'timeout') {
          this.logger.warn(`${label} still unsettled after ${BROKER_STEP_DEADLINE_MS}ms at create — ${recovery}`, {
            workspaceId: workspace.id,
          });
        }
      } catch (err: any) {
        this.logger.warn(`${label} failed at create — ${recovery}`, {
          workspaceId: workspace.id,
          error: err?.message || String(err),
        });
      } finally {
        clearTimeout(timer);
      }
    };

    // Post-commit broker push. A broker outage doesn't unwind the workspace
    // (the row is committed; the startup backfill picks it up on the next
    // workspaces-api restart). Logged distinctly so a regressed push pipeline
    // is visible.
    // accountJwt is null in the OSS edition (no per-tenant account was minted —
    // shared JetStream), so there is nothing to push to a resolver.
    if (this.natsAccountPusher && accountJwt) {
      await bounded('NATS account push', 'will retry on next backfill', () =>
        this.natsAccountPusher!.pushOne(accountJwt, workspace.id));
    }

    // Phase E C5 — hot-add to the EventsBusPool. Runs AFTER the account JWT
    // push so the broker resolver knows about the account before we try to
    // open a user-authed connection inside it. A missed attachment is
    // recoverable on next workspaces-api restart (start() re-enumerates), but
    // the trade-off without hot-add is that the workspace can receive
    // webhooks the runner won't see until then.
    if (this.eventsBusPool) {
      await bounded('events-bus pool hot-add', 'will retry on next restart', () =>
        this.eventsBusPool!.attachWorkspaceById(workspace.id));
    }

    // Cost consumer hot-add. Same posture as the EventsBusPool hot-add above.
    // Without this, the workspace's cost.recorded.<wsId> messages accumulate
    // in the JetStream backlog unconsumed until next workspaces-api restart
    // drains them — the cost ledger appears frozen at zero rows for the new
    // workspace's agents.
    if (this.costConsumer) {
      await bounded('cost consumer hot-add', 'will retry on next restart', () =>
        this.costConsumer!.attachWorkspaceById(workspace.id));
    }

    // P3 board projector hot-add — same posture as the cost consumer above.
    if (this.boardProjector) {
      await bounded('board projector hot-add', 'will retry on next restart', () =>
        this.boardProjector!.attachWorkspaceById(workspace.id));
    }

    // P1-31 — runtime-api cost-cap hard-enforcement hot-add. Cross-service twin of the cost-consumer
    // hot-add above: without it, runtime-api has no subscriber for this workspace's cost.cap.hard.<wsId>
    // events until its next restart, so the workspace's agents could spend past the WS3 hard cost cap
    // unchecked. Runs AFTER the account JWT push (line ~187) so runtime-api can open the per-account
    // connection. Best-effort: runtime-api's boot enumeration reconciles a miss.
    if (this.runtimeCapHard) {
      await bounded('runtime cap-hard hot-add', 'will retry on next runtime-api restart', () =>
        this.runtimeCapHard!.attach(workspace.id));
    }

    // Slack-faithful #general — every workspace gets a default channel where
    // all members are automatic. Outside the TX because chat-meta writes to
    // NATS KV, not PG. Failure logs but doesn't unwind (runtime-api's
    // globalChannel() lazy-creates on first listChannels as safety net).
    const ownerPrincipal = await ensureHumanPrincipal(this.db, ownerId).catch(() => null);
    if (ownerPrincipal) {
      await bounded('#general bootstrap', 'runtime-api lazy-creates on first read', () =>
        this.generalChannel.createGeneral(workspace.id, ownerPrincipal.id, oracleAgentId));
    } else {
      this.logger.warn('Skipping #general bootstrap — owner principal could not be resolved', {
        workspaceId: workspace.id,
        ownerId,
      });
    }

    // WS-WORKFLOWS Phase 5 — install built-in workflow templates (D-WF-3
    // feature-pipeline + 4 connector-bundled templates). Best-effort: the
    // installer is idempotent per spec.id (skip-if-exists), and any failure
    // logs but doesn't unwind the workspace. The workflows can be installed
    // later by re-running the installer (a backfill script can call the
    // same `installToWorkspace`). The author is recorded as the workspace's
    // owner so the audit trail has a real principal.
    if (this.workflowInstaller) {
      try {
        const result = await this.workflowInstaller.installToWorkspace(workspace.id, ownerId);
        this.logger.info('Built-in workflows installed for new workspace', {
          workspaceId: workspace.id,
          installed: result.installed.length,
          skipped: result.skipped.length,
          failed: result.failed.length,
          ...(result.failed.length > 0 ? { failures: result.failed } : {}),
        });
      } catch (err: any) {
        this.logger.warn('Built-in workflow installer threw — workspace continues without them', {
          workspaceId: workspace.id,
          error: err?.message || String(err),
        });
      }
    }

    // Seed the baseline skill catalog (@nomik/skills) into the new workspace's knowledge base.
    // Placed BEFORE the Oracle auto-start so the procedures are present when the Oracle's session
    // boots and first fetches GET /knowledge?type=skill. Best-effort + idempotent: a seed failure
    // logs but never unwinds the workspace (skills are an enhancement, not the floor).
    if (this.skillSeeder) {
      try {
        const { seeded, skipped } = await this.skillSeeder.seed(workspace.id);
        this.logger.info('Baseline skills seeded for new workspace', { workspaceId: workspace.id, seeded, skipped });
      } catch (err: any) {
        this.logger.warn('Baseline skill seed failed — workspace continues without them', {
          workspaceId: workspace.id,
          error: err?.message || String(err),
        });
      }
    }

    // next-UX gaps/12 A0 — deterministic arrival detection: wake the Oracle to run the OWNER
    // orientation, unprompted (day-one is never blank). Placed AFTER the skill seed so the
    // baseline procedures are present when Nomik wakes; JetStream durability holds the message
    // for a fleet that hasn't bound a provider yet. Best-effort like every post-commit step.
    if (ownerPrincipal) {
      void this.arrivalNotifier?.notifyArrived({
        workspaceId: workspace.id,
        memberId: ownerPrincipal.id,
        // The principal row carries no display name here; the directive tells Nomik to
        // resolve the real name from the member roster before greeting.
        displayName: 'the owner',
        role: 'owner',
        via: 'signup',
      });
    }

    // next-UX P5 — stamp the workspace's solo organization (the org tier). Non-personal workspaces
    // belong to an org; this calls the SECURITY DEFINER ensure_solo_org_for_caller (owner-verified)
    // so the new workspace gets — idempotently — a solo org owned by its owner, completing the
    // org-linking the mig-212 backfill did for existing workspaces. Placed AFTER the owner principal
    // is ensured (above) so the org has an owner member. Best-effort + idempotent: a failure logs and
    // never unwinds — org_id stays null and ensure_solo_org is re-runnable. Personal spaces are skipped
    // (private homes aren't org-grouped, matching the backfill).
    if (workspaceData.kind !== 'personal') {
      try {
        await this.db.query('SELECT workspace.ensure_solo_org_for_caller($1, $2)', [workspace.id, ownerId]);
      } catch (err: any) {
        this.logger.warn('solo-org stamp failed at create — org_id stays null, re-runnable', {
          workspaceId: workspace.id,
          error: err?.message || String(err),
        });
      }
    }

    // Best-effort: kick off the Oracle's sandbox session in the background.
    // The workspace-create response returns immediately; the Oracle appears
    // in the agent roster in 'pending'/'connecting' status until its first
    // heartbeat lands. A failed start is logged + the WS2 reconciler will
    // re-fire on the next sweep. Either auth credential (Bearer header or
    // BFF cookie) is enough; only skip when both are missing.
    if (oracleAgentId && (caller.userAuthorizationHeader || caller.userCookieHeader)) {
      this.oracleAutoStart.start({
        workspaceId: workspace.id,
        oracleAgentId,
        userAuthorizationHeader: caller.userAuthorizationHeader,
        userCookieHeader: caller.userCookieHeader,
      });
    } else if (oracleAgentId) {
      this.logger.info('Skipping Nomik auto-start — no caller auth (Authorization header or cookie) forwarded (WS2 reconciler will pick it up)', {
        workspaceId: workspace.id,
      });
    }

    return { workspace };
  }
}
