// 🔵 APPLICATION — APPROVAL-FLOW-REDESIGN v0.2 Phase β2 (split + carrying-out).
//
// The load-bearing inversion (D-AG-5 / D-AP-1): on APPROVE, the PLATFORM
// executes the held action server-side (it has the typed action + the vault
// creds) and records the result. The agent never re-performs it — closes
// the "agent didn't see I approved" / duplicate-card / forgot-to-re-ask bug
// classes. The agent left the loop the moment the dispatcher returned
// `approval-required`.
//
// v0.2 splits the service into three explicit surfaces:
//   - `resolve(id, decision, ...)` — JUST the atomic flip pending → approved/denied.
//     Phase ε's agent-side resolve_approval handler calls this when the agent
//     is the approver.
//   - `executeApproved(record)` — JUST the carry-out step (markCarryingOut →
//     dispatchConnectorAction → markExecuted/markFailed). Phase θ's
//     StuckApprovalReconciler calls this to RETRY a stuck-approved row.
//   - `resolveAndMaybeExecute(...)` — the orchestrator the HTTP route uses
//     (resolve, then on changed+approve+connector.action, executeApproved).
//
// Server-executable kinds register an executor in ACTION_EXECUTORS (below) —
// `connector.action` is the v1 entry; later phases (connector-lifecycle, records,
// modules, mandates, …) add their own executor WITHOUT touching the carry-out loop.
// Other action kinds (agent.hire, workflow.activate, adhoc) register no executor and
// resolve to `approved`, their own downstream picking up via the transition event
// (Phase γ): HireApprovalDecorator for agent.hire; WorkflowRunner for
// workflow.activate; the agent for adhoc.
//
// RLS contract: callers MUST run inside db.runInWorkspace({ workspaceId }) —
// the same scope the resolve endpoint binds from the URL workspace id.

import type { Database } from '@nomik/platform';
import type { ActionKind, Approval, ApprovalRecord } from '@nomik/platform';
import type { Logger } from 'winston';
import { ActionApprovalRepository } from './ActionApprovalRepository';
import { ActionGrantRepository, type ActionGrantRepositoryContract } from './ActionGrantRepository';
import { dispatchConnectorAction } from '../connectors/actionDispatcher';
import { getConnector } from '../connectors/registry';
import { PostgresConnectorRepository } from '../connectors/PostgresConnectorRepository';
import { PostgresRecordsRepository } from '../records/infrastructure/PostgresRecordsRepository';
import { DefineObjectTypeUseCase, RenameFieldUseCase, PromoteFieldUseCase } from '../records/application/RecordUseCases';
import type { FieldDef } from '../records/domain/fieldSchema';
import type { PromotablePgType } from '../records/domain/types';
import { ModuleConfigRepository } from '../suite/ModuleConfigRepository';
import { applyModuleInstall } from '../suite/applyModule';
import { PostgresExternalAgentRepository } from '../external-agents/infrastructure/PostgresExternalAgentRepository';
import { assertPublicUrl } from '../web/ssrf';
import { PostgresAutonomyRepository } from '../../infrastructure/repositories/PostgresAutonomyRepository';
import type { AutonomyPosture } from '../../domain/repositories/AutonomyRepository';
import { PostgresMembershipRepository } from '../../infrastructure/repositories/PostgresMembershipRepository';
import type { MemberRole } from '../../domain/repositories/MembershipRepository';
import { PostgresInvitationRepository } from '../../infrastructure/repositories/PostgresInvitationRepository';
import { applyMemberInvite, type MemberInviteOutcome } from '../../application/applyMemberInvite';
import { PostgresWorkspaceRepository } from '../../infrastructure/repositories/PostgresWorkspaceRepository';

// ── Executor registry (D-AG-5 carry-out spine) ───────────────────────────────
// `executeApproved` is generic over ActionKind: each server-executable kind
// registers a {canExecute, run} pair here and inherits the shared carry-out
// machinery (markCarryingOut → run → markExecuted | markFailed → maybeCreateGrant).
// Adding a capability later (connector.revoke, record.schema, module.install, …)
// is "declare the kind + map its risk + register an executor here + add the MCP
// tool" — no edit to the loop below. See docs/specs/AGENT-CAPABILITY-GAP-AUDIT.md §7.
export interface ActionExecutorDeps {
  db: Database;
  logger?: Logger;
}
/** The carry-out result every executor returns — decoupled from the connector-specific
 *  DispatchResult so non-connector executors (records, mandates, modules, workspace, …) aren't
 *  forced to fabricate a ConnectorKind/widget. DispatchResult is assignable to this, so the
 *  connector.action executor returns dispatchConnectorAction() unchanged. */
export type ExecutorResult =
  | { ok: true; data: unknown; widget?: unknown }
  | { ok: false; code: string; message: string };
export interface ActionExecutor {
  /** True only when the record carries everything `run` needs. False → the record
   *  is left in `approved` with NO transition — preserving the historical guard
   *  that a malformed/non-executable approval is never advanced to carrying-out. */
  canExecute(record: ApprovalRecord): boolean;
  /** Carry out the held effect server-side. The loop maps ok → markExecuted,
   *  !ok → markFailed(`${code}: ${message}`). */
  run(record: ApprovalRecord, deps: ActionExecutorDeps): Promise<ExecutorResult>;
}

const ACTION_EXECUTORS: Partial<Record<ActionKind, ActionExecutor>> = {
  'connector.action': {
    canExecute: (record) => Boolean(record.action.bindingId && record.action.actionName),
    run: (record, deps) =>
      dispatchConnectorAction(deps, {
        workspaceId: record.workspaceId,
        bindingId: record.action.bindingId!,
        actionName: record.action.actionName!,
        input: record.action.input,
        principalId: 'system',
        // NO gate — this IS the approved execution.
      }),
  },
  // AGENT-CAPABILITY-GAP-AUDIT Phase 2 — disconnect a connector binding on approve.
  // access-class (gate always holds for an agent); the human approve IS the authorization.
  'connector.revoke': {
    canExecute: (record) => Boolean(record.action.bindingId),
    run: async (record, deps) => {
      const repo = new PostgresConnectorRepository(deps.db);
      const revoked = await repo.revoke(record.action.bindingId!);
      return revoked
        ? { ok: true, data: { bindingId: revoked.id, kind: revoked.kind, status: 'revoked' } }
        : { ok: false, code: 'connector_revoke_failed', message: `binding ${record.action.bindingId} not found or already revoked` };
    },
  },
  // AGENT-CAPABILITY-GAP-AUDIT Phase 3 — apply an agent-requested schema change on approve.
  // The payload (op + args) rides in action.input; the use-cases are self-constructed from db so no
  // Container wiring is needed (logger falls back to console for the use-cases' optional logging).
  'record.schema': {
    canExecute: (record) => Boolean(record.action.input && typeof record.action.input === 'object'),
    run: async (record, deps) => {
      const logger = deps.logger ?? (console as unknown as Logger);
      const repo = new PostgresRecordsRepository(deps.db, logger);
      const input = (record.action.input ?? {}) as {
        op?: string; key?: string; label?: string; fields?: FieldDef[];
        objectType?: string; from?: string; to?: string; field?: string; pgType?: PromotablePgType;
      };
      try {
        switch (input.op) {
          case 'define_type': {
            const ot = await new DefineObjectTypeUseCase(repo, logger).execute({ key: input.key!, label: input.label!, fields: input.fields ?? [], principalId: record.requesterId });
            return { ok: true, data: ot };
          }
          case 'rename_field': {
            const res = await new RenameFieldUseCase(repo, logger).execute(input.objectType!, input.from!, input.to!, record.requesterId);
            return { ok: true, data: res };
          }
          case 'promote_field': {
            await new PromoteFieldUseCase(repo).execute(input.objectType!, input.field!, input.pgType!);
            return { ok: true, data: { objectType: input.objectType, field: input.field, promoted: true } };
          }
          default:
            return { ok: false, code: 'invalid_schema_op', message: `unknown record.schema op: ${String(input.op)}` };
        }
      } catch (err) {
        return { ok: false, code: 'record_schema_failed', message: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  // AGENT-CAPABILITY-GAP-AUDIT Phase 4 — apply an agent-requested suite module install/uninstall on
  // approve, via the SAME applyModuleInstall the owner route uses (entitlement was checked at request).
  'module.manage': {
    canExecute: (record) => Boolean((record.action.input as { moduleId?: string } | undefined)?.moduleId),
    run: async (record, deps) => {
      const logger = deps.logger ?? (console as unknown as Logger);
      const input = (record.action.input ?? {}) as { op?: string; moduleId?: string };
      const configs = new ModuleConfigRepository(deps.db, logger);
      try {
        if (input.op === 'uninstall') {
          const uninstalled = await configs.uninstall(record.workspaceId, input.moduleId!);
          return { ok: true, data: { uninstalled, moduleId: input.moduleId } };
        }
        const result = await applyModuleInstall(deps.db, logger, configs, record.workspaceId, input.moduleId!, record.requesterId);
        return { ok: true, data: result };
      } catch (err) {
        return { ok: false, code: 'module_manage_failed', message: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  // AGENT-CAPABILITY-GAP-AUDIT Phase 6 — register/revoke an external (BYO) agent on approve. register
  // RE-VALIDATES the endpoint URL via the SSRF guard at EXECUTE time (DNS could have changed since the
  // request — TOCTOU-safe), mirroring the human bind route.
  'external_agent.manage': {
    canExecute: (record) => Boolean((record.action.input as { op?: string } | undefined)?.op),
    run: async (record, deps) => {
      const logger = deps.logger ?? (console as unknown as Logger);
      const input = (record.action.input ?? {}) as { op?: string; label?: string; endpointUrl?: string; grantedTools?: string[]; externalAgentId?: string };
      const repo = new PostgresExternalAgentRepository(deps.db, logger);
      try {
        if (input.op === 'revoke') {
          const agent = await repo.revoke(input.externalAgentId!);
          return agent
            ? { ok: true, data: { id: agent.id, status: agent.status } }
            : { ok: false, code: 'external_agent_not_found', message: `external agent ${input.externalAgentId} not found` };
        }
        await assertPublicUrl((input.endpointUrl ?? '').trim()); // 🔒 re-validate at execute (TOCTOU)
        const agent = await repo.register({
          label: (input.label ?? '').trim(),
          endpointUrl: (input.endpointUrl ?? '').trim(),
          grantedTools: input.grantedTools ?? [],
          createdByPrincipalId: record.requesterId,
        });
        return { ok: true, data: { id: agent.id, label: agent.label, status: agent.status } };
      } catch (err) {
        return { ok: false, code: 'external_agent_manage_failed', message: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  // AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — commit an agent-PROPOSED autonomy-dial change on
  // approve. The human approver IS the authority (recorded as the principal that set the posture); the
  // agent never sets the dial directly (the propose path holds; only a human resolves — peerResolve
  // names no agent approver here).
  'autonomy.set': {
    canExecute: (record) => Boolean((record.action.input as { posture?: unknown } | undefined)?.posture),
    run: async (record, deps) => {
      const logger = deps.logger ?? (console as unknown as Logger);
      const input = (record.action.input ?? {}) as { posture?: AutonomyPosture };
      if (!input.posture) return { ok: false, code: 'autonomy_set_invalid', message: 'approval carried no posture' };
      try {
        const rec = await new PostgresAutonomyRepository(deps.db, logger).put(record.workspaceId, record.approverId ?? 'system', input.posture);
        return { ok: true, data: { posture: rec.posture, updatedAt: rec.updatedAt } };
      } catch (err) {
        return { ok: false, code: 'autonomy_set_failed', message: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  // AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — commit an agent-PROPOSED membership change on
  // approve. change_role / remove are clean single-repo calls; the last-owner floor lives in the repo
  // (LastOwnerRemovalError → a clean failure). Invite (add) is intentionally NOT here — its
  // add-or-invite + email branching must be reused (controller path), never replicated.
  'member.manage': {
    canExecute: (record) => {
      const i = record.action.input as { op?: string; principalId?: string; email?: string } | undefined;
      return Boolean(i && (i.op === 'invite' ? i.email : i.principalId));
    },
    run: async (record, deps) => {
      const logger = deps.logger ?? (console as unknown as Logger);
      const input = (record.action.input ?? {}) as { op?: string; principalId?: string; email?: string; role?: MemberRole };
      const repo = new PostgresMembershipRepository(deps.db, logger);
      try {
        if (input.op === 'invite') {
          // The human approver is the inviter-of-record (the invite runs on their authority).
          let out: MemberInviteOutcome | undefined;
          await deps.db.runInWorkspace({ workspaceId: record.workspaceId }, async () => {
            out = await applyMemberInvite(repo, new PostgresInvitationRepository(deps.db, logger), logger, record.workspaceId, input.email!, input.role ?? 'member', record.approverId ?? record.requesterId);
          });
          return { ok: true, data: out };
        }
        if (input.op === 'remove') {
          const removed = await repo.removeMember(record.workspaceId, input.principalId!);
          return removed
            ? { ok: true, data: { removed: true, principalId: input.principalId } }
            : { ok: false, code: 'member_not_found', message: `member ${input.principalId} not found` };
        }
        const result = await repo.changeRole(record.workspaceId, input.principalId!, input.role!);
        return result
          ? { ok: true, data: { principalId: input.principalId, role: input.role, previousRole: result.previousRole } }
          : { ok: false, code: 'member_not_found', message: `member ${input.principalId} not found` };
      } catch (err) {
        // LastOwnerRemovalError (and any other) → clean failure (markFailed records the message).
        return { ok: false, code: 'member_manage_failed', message: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  // AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — commit an agent-PROPOSED workspace settings change
  // (name/description) on approve. access-class → always held; a human approves; repo.update is RLS-scoped.
  'workspace.update': {
    canExecute: (record) => {
      const i = record.action.input as { name?: unknown; description?: unknown } | undefined;
      return Boolean(i && (typeof i.name === 'string' || typeof i.description === 'string'));
    },
    run: async (record, deps) => {
      const logger = deps.logger ?? (console as unknown as Logger);
      const input = (record.action.input ?? {}) as { name?: string; description?: string };
      try {
        let ws: { id: string; name: string } | undefined;
        await deps.db.runInWorkspace({ workspaceId: record.workspaceId }, async () => {
          ws = await new PostgresWorkspaceRepository(deps.db, logger).update(record.workspaceId, { name: input.name, description: input.description });
        });
        return { ok: true, data: { id: ws?.id, name: ws?.name } };
      } catch (err) {
        return { ok: false, code: 'workspace_update_failed', message: err instanceof Error ? err.message : String(err) };
      }
    },
  },
};

export interface ResolveOutcome {
  /** The record after resolution (and execution, if it ran). Null if not found. */
  record: ApprovalRecord | null;
  /** Whether this call flipped a pending record (false on a replayed/idempotent resolve). */
  changed: boolean;
  /** Whether the platform executed the held action server-side. */
  executed: boolean;
  /** The raw dispatch result when execution was attempted (for the channel receipt). */
  execution?: ExecutorResult;
}

/** Outcome of the carry-out half — exposed for Phase θ's reconciler retry path. */
export interface ExecuteOutcome {
  record: ApprovalRecord;
  executed: boolean;
  execution?: ExecutorResult;
}

export class ActionApprovalService {
  private readonly repo: ActionApprovalRepository;
  private readonly grants: ActionGrantRepositoryContract;

  constructor(
    private readonly db: Database,
    private readonly logger?: Logger,
  ) {
    this.repo = new ActionApprovalRepository(db);
    this.grants = new ActionGrantRepository(db);
  }

  get approvals(): ActionApprovalRepository {
    return this.repo;
  }

  /**
   * Atomic flip pending → approved/denied. First-click-wins (the underlying
   * UPDATE pins `WHERE status='pending'`); idempotent on replay. Does NOT
   * execute — callers chain to `executeApproved()` when they want the
   * server-side carry-out.
   */
  resolve(
    id: string,
    decision: 'approve' | 'deny',
    approverId: string,
    reason?: string,
  ): Promise<{ record: ApprovalRecord | null; changed: boolean }> {
    return this.repo.resolve(id, decision, approverId, reason);
  }

  /**
   * Server-execute a freshly-approved connector action. Transitions
   * `approved → carrying-out → executed | failed` so the operator UI renders
   * the running spinner via Phase γ's transition event (D-AP-17).
   *
   * Idempotent: if the record is no longer 'approved' (carrying-out already
   * started by a parallel reconciler, or terminal), markCarryingOut returns
   * null and we short-circuit with `executed: false`. Non-connector actions
   * return `executed: false` immediately (the platform doesn't carry these out
   * here — hire / workflow.activate / records.action / adhoc are executed by
   * their own handlers, not this approval-execute path).
   */
  async executeApproved(record: ApprovalRecord): Promise<ExecuteOutcome> {
    const executor = ACTION_EXECUTORS[record.action.kind];
    // No registered executor (agent.hire / workflow.activate / adhoc) OR a
    // non-executable record (e.g. a connector.action missing binding/action) →
    // leave it in `approved`, untouched; its own downstream (or a re-approve)
    // carries it out. Identical to the pre-registry early-return.
    if (!executor || !executor.canExecute(record)) {
      return { record, executed: false };
    }

    // Mark carrying-out FIRST so the operator UI shows the spinner from the
    // moment dispatch starts, not only after it returns. Null = lost the
    // transition race (another reconciler or replay beat us); short-circuit.
    const carrying = await this.repo.markCarryingOut(record.id);
    if (!carrying) return { record, executed: false };

    try {
      const execution = await executor.run(record, { db: this.db, logger: this.logger });
      if (execution.ok) {
        const finalRec = await this.repo.markExecuted(record.id, {
          data: execution.data,
          widget: execution.widget,
        });
        // STANDING-GRANT auto-create — the operator's approve becomes a
        // permission for ALL future calls of the same (agent, kind, action,
        // verb). Default TTL = none (revoke explicitly). Idempotent: the
        // grant table's partial-unique active-scope index makes a duplicate
        // insert structurally fail, repo handles 23505 → re-read. Best-
        // effort: a grant-create failure does NOT roll back the executed
        // status (the action ran; the grant write is purely an optimization
        // for the NEXT call — operator can re-approve if it's missing).
        await this.maybeCreateGrant(record);
        return { record: finalRec ?? carrying, executed: true, execution };
      }
      const failed = await this.repo.markFailed(record.id, `${execution.code}: ${execution.message}`);
      return { record: failed ?? carrying, executed: false, execution };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger?.warn?.('approved action execution threw', { approvalId: record.id, error: detail });
      const failed = await this.repo.markFailed(record.id, detail);
      return { record: failed ?? carrying, executed: false };
    }
  }

  /**
   * Operator-initiated cancel of a pending approval. Cascades to revoke any
   * standing grant that was created from this approval (orphaned standing
   * access is the worst-of-both: operator revoked the approval-as-evidence
   * but the grant still authorizes future calls). Idempotent: a replay
   * returns changed=false and doesn't double-revoke.
   */
  async cancelAndCascade(
    id: string,
    cancelledBy: string,
    reason?: string,
  ): Promise<{ record: ApprovalRecord | null; changed: boolean; grantsRevoked: string[] }> {
    // The repo's cancel() requires requesterId match; for operator-driven
    // cancel we pass the approval's actual requesterId so the WHERE clause
    // matches. Fetch first to get the requester.
    const existing = await this.repo.getById(id);
    if (!existing) return { record: null, changed: false, grantsRevoked: [] };
    const cancelOutcome = await this.repo.cancel(id, existing.requesterId, reason);
    // ALWAYS cascade-revoke grants tied to this approval, even on idempotent
    // replays — the operator's intent is "revoke standing access tied to
    // this approval", regardless of whether the status flip ran this call.
    const grantsRevoked = await this.grants.revokeByApproval({
      approvalId: id,
      revokedBy: cancelledBy,
      reason: reason ?? `cascaded from approval cancel by ${cancelledBy}`,
    });
    return { record: cancelOutcome.record, changed: cancelOutcome.changed, grantsRevoked };
  }

  /**
   * Auto-create a standing grant for (agent, kind, action, verb) on
   * approve+execute. The verb is the connector adapter's `classifyVerb`
   * output for the action's input. Reads never reach here (their gate is
   * bypassed upstream); only gated writes/sends/admin create grants.
   * Best-effort — a grant write that fails doesn't change the executed
   * status, and the operator can re-approve to retry the grant.
   */
  private async maybeCreateGrant(record: ApprovalRecord): Promise<void> {
    try {
      const action = record.action;
      if (action.kind !== 'connector.action') return;
      if (!action.actionName || !action.connectorKind) return;
      const connector = getConnector(action.connectorKind as Parameters<typeof getConnector>[0]);
      const actionDef = connector?.actions?.find((a) => a.name === action.actionName);
      if (!actionDef?.classifyVerb) return;
      const verb = (actionDef.classifyVerb as (i: unknown) => string | null)(action.input);
      if (!verb) return;
      // Verb=read shouldn't even reach here (reads bypass the gate upstream),
      // but guard defensively — never create a standing grant for a read.
      if (verb === 'read') return;
      // SAFETY FLOOR — money + destructive are NEVER auto-granted. Approving one
      // such action authorizes only THAT action, never an unbounded standing
      // pass: repeated money/destructive authorization requires an explicitly
      // SIGNED, capped mandate (createSignedMandate), not an implied grant. The
      // DB CHECK forces a CAPPED row to source='signed', but an UNcapped
      // auto-grant for money would slip past it — so we stop it at creation.
      if (record.riskCategory === 'money' || record.riskCategory === 'destructive') {
        this.logger?.info?.('action_grant.skipped_floor_category', {
          workspaceId: record.workspaceId,
          requesterId: record.requesterId,
          connectorKind: action.connectorKind,
          actionName: action.actionName,
          riskCategory: record.riskCategory,
          verb,
        });
        return;
      }
      await this.grants.create({
        workspaceId: record.workspaceId,
        requesterId: record.requesterId,
        connectorKind: action.connectorKind,
        actionName: action.actionName,
        verb,
        grantedBy: record.approverId || 'system',
        approvalId: record.id,
        // No expiry — operator must explicitly revoke.
      });
      this.logger?.info?.('action_grant.created', {
        workspaceId: record.workspaceId,
        requesterId: record.requesterId,
        connectorKind: action.connectorKind,
        actionName: action.actionName,
        verb,
        approvalId: record.id,
      });
    } catch (err) {
      this.logger?.warn?.('action_grant.create_failed', {
        approvalId: record.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Orchestrator — the HTTP resolve route + the KV-path callers use this.
   * resolve() + executeApproved() chained. Idempotent end-to-end.
   */
  async resolveAndMaybeExecute(
    id: string,
    decision: 'approve' | 'deny',
    approverId: string,
    reason?: string,
  ): Promise<ResolveOutcome> {
    const { record, changed } = await this.resolve(id, decision, approverId, reason);
    if (!record) return { record: null, changed: false, executed: false };
    if (!changed || decision === 'deny' || record.status !== 'approved') {
      return { record, changed, executed: false };
    }
    const exec = await this.executeApproved(record as Approval);
    return { record: exec.record, changed, executed: exec.executed, execution: exec.execution };
  }
}
