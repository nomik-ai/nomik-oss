// 🔴 PRESENTATION LAYER - Workspace + Vault Routes

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireHuman, requireWorkspaceActive, primitiveTag, workspaceContext, principalContext, rateLimit, requireQuota, ApiResponse, approvalExpiry, riskCategoryForActionKind, type TypedAction } from '@nomik/platform';
import { ActionApprovalRepository } from '../../modules/approvals/ActionApprovalRepository';
import { WorkspaceController } from '@presentation/controllers/WorkspaceController';
import { VaultController } from '@presentation/controllers/VaultController';
import { MembershipController } from '@presentation/controllers/MembershipController';
import { GdprController } from '@presentation/controllers/GdprController';
import { MemberContextController } from '@presentation/controllers/MemberContextController';
import { MemberContextEngineController } from '@presentation/controllers/MemberContextEngineController';
import { requireWorkspacesQuota } from '@presentation/middleware/requireWorkspacesQuota';
import { rejectPersonalMemberWrite } from '@presentation/middleware/rejectPersonalMemberWrite';

export function createWorkspaceRoutes(
  workspaceController: WorkspaceController,
  vaultController: VaultController,
  membershipController: MembershipController,
  gdprController: GdprController,
  memberContextController: MemberContextController,
  memberContextEngineController: MemberContextEngineController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router();

  // WS-ISO (D6/D7): every workspace-scoped route runs under FORCEd Row-Level Security.
  // - principalContext binds app.current_principal so cross-workspace reads (list)
  //   and create see exactly the caller's memberships.
  // - requireRole gates the role (member/admin/owner of the :id workspace) and
  //   workspaceContext binds app.current_workspace so the scoped query is isolated.
  // A non-member or under-privileged caller is rejected 403 before the controller;
  // the DB denies anything that slips past.
  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const admin = requireRole(db, 'admin', { workspaceParam: 'id' });
  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const asPrincipal = principalContext(db);
  // Exemptions (intentionally NOT gated by `active`): GET reads, kill-switch
  // toggle itself, GDPR erase (right-to-erasure must always honor), DELETE
  // /workspaces/:id (owner-destructive; pause is moot for the deletion path).
  const active = requireWorkspaceActive(db);
  // IDENTITY-UNIFICATION.md §3.3 — workspace lifecycle, membership changes,
  // vault writes, GDPR primitives, and member-context cross-reads are all
  // human-only contracts. requireHuman() returns 403 `agent_forbidden` at the
  // route boundary so agents get structured signal, not a downstream failure.
  const humanOnly = requireHuman();

  // WS-ISO G23 — per-workspace/per-principal rate limiters. Tuned conservatively;
  // adjust per-route as real traffic dictates. Positioned AFTER the gate middleware
  // so req.ctx.workspaceId / req.principal.id are populated as the key dimension.
  const limitWriteByPrincipal = rateLimit({ by: 'principal', max: 10, windowMs: 60_000 });
  const limitWriteByWorkspace = rateLimit({ by: 'workspace', max: 30, windowMs: 60_000 });
  const limitEraseByWorkspace = rateLimit({ by: 'workspace', max: 5, windowMs: 60_000 });

  // Create has no workspace context yet; the creator is recorded as the first
  // owner member by the use case so subsequent gated routes admit them.
  // WS9 C2 — per-principal `max_workspaces` gate. Counts the principal's
  // currently-owned workspaces against the best tier they have across all of
  // them; 402 plan-limit on hit. Pairs after `asPrincipal` so req.principal.id
  // is populated.
  router.post('/workspaces', authMiddleware, asPrincipal, humanOnly, limitWriteByPrincipal,
    requireWorkspacesQuota(db),
    (req, res) => workspaceController.createWorkspace(req, res));
  // next-UX P1 (spaces) — idempotent ENSURE of the caller's 🔒 personal space. NO
  // requireWorkspacesQuota: the private home is quota-exempt (one per human, never
  // counted against max_workspaces). Distinct literal path, so it never collides
  // with the `/workspaces/:id` GET (different method + segment). Returns 200 (exists)
  // or 201 (created).
  router.post('/workspaces/personal', authMiddleware, asPrincipal, humanOnly, limitWriteByPrincipal,
    (req, res) => workspaceController.ensurePersonalWorkspace(req, res));
  router.get('/workspaces', authMiddleware, asPrincipal, humanOnly, (req, res) => workspaceController.getUserWorkspaces(req, res));

  // next-UX P1 (spaces, frame 06) — GET /v1/members: the caller's CROSS-space people directory.
  // NOT workspace-scoped (no :id, no workspaceContext) — it spans every team/org space the caller is
  // in. Mounts under asPrincipal only; the SECURITY DEFINER workspace.member_directory fn (mig 206)
  // does the cross-workspace aggregation a normal scoped query can't (the workspace_members policy
  // hides peers when no workspace is bound) AND keeps the privacy invariant (hasPrivateSpace boolean,
  // never the personal ws id — "a lock, not a link"). Human-only people surface.
  router.get('/members', authMiddleware, asPrincipal, humanOnly, (req, res) => membershipController.listDirectory(req as any, res));
  // Read of a single workspace is agent-callable (Nomik reads its own workspace).
  router.get('/workspaces/:id', authMiddleware, member, scoped, (req, res) => workspaceController.getWorkspaceById(req, res));
  router.put('/workspaces/:id', authMiddleware, admin, humanOnly, scoped, active, (req, res) => workspaceController.updateWorkspace(req, res));
  router.delete('/workspaces/:id', authMiddleware, owner, humanOnly, primitiveTag('workspace.delete'), scoped, (req, res) => workspaceController.deleteWorkspace(req, res));

  // WS-ISO PR5 — per-workspace encrypted credential vault. Admin gate (credential.grant /
  // credential.revoke from the parity contract); plaintext values NEVER leave the host
  // (set returns a summary; list returns key names only; getSecret is internal-only).
  //
  // PR6 quotas — `max_vault_secrets` ceiling on the create path. Counts under the
  // active workspace's RLS scope (workspaceContext above binds the GUC), so the
  // queries here see ONLY this workspace's rows. setSecret is an UPSERT (`ON
  // CONFLICT (workspace_id, key_name) DO UPDATE`), so the gate must be upsert-
  // aware: an UPDATE doesn't add a row and must NOT be blocked at the ceiling.
  // Subtract 1 from the total when the body's `key` already exists, so `current
  // < ceiling` holds for in-place rotations of an existing credential. New keys
  // 429 at-or-above the tier limit BEFORE the controller fires.
  // Explicit `workspace_id = $1` — defense-in-depth on top of FORCEd RLS so the
  // count is correct regardless of the connection's role posture. req.params.id
  // is the workspace (route is /v1/workspaces/:id/secrets).
  const countSecrets = async (req: any, db2: Database): Promise<number> => {
    const wsId = req?.params?.id;
    const total = await db2.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM workspace.vault_secrets WHERE workspace_id = $1',
      [wsId]
    );
    const totalN = parseInt(total.rows[0]?.n ?? '0', 10);
    const key = typeof req?.body?.key === 'string' ? req.body.key.trim() : '';
    if (!key) return totalN;
    const exists = await db2.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2',
      [wsId, key]
    );
    return parseInt(exists.rows[0]?.n ?? '0', 10) > 0 ? totalN - 1 : totalN;
  };
  router.post('/workspaces/:id/secrets', authMiddleware, admin, humanOnly, primitiveTag('credential.grant'), scoped, active, limitWriteByWorkspace, requireQuota(db, 'max_vault_secrets', countSecrets), (req, res) => vaultController.setSecret(req as any, res));
  router.get('/workspaces/:id/secrets', authMiddleware, admin, humanOnly, scoped, (req, res) => vaultController.listKeys(req as any, res));
  router.delete('/workspaces/:id/secrets/:key', authMiddleware, admin, humanOnly, scoped, active, (req, res) => vaultController.deleteSecret(req as any, res));

  // WS-ISO PR-MEMBERS — workspace membership (D7 multi-owner). Reads open to any
  // member (everyone in a workspace can see the roster); writes admin-gated
  // (member.invite/.change_role/.remove from the parity contract). The D4 human-only
  // floor "cannot remove/demote the last owner" is enforced in the repo and returns 409.
  router.get('/workspaces/:id/members', authMiddleware, member, scoped, (req, res) => membershipController.listMembers(req as any, res));
  // WS9 C2 — `max_seats` ceiling on member invite. Counts workspace_members
  // under the active workspace's RLS scope (workspaceContext above bound the
  // GUC). 402 plan-limit (billing-driven dimension) — semantically distinct
  // from a 429 rate-limit; the UI surfaces an upgrade prompt rather than a
  // retry-later hint.
  //
  // FIX-2 P0-1 / F4: the WHERE workspace_id = $1 predicate is defense-in-depth
  // on top of the now-FORCEd RLS on workspace_members (migration 090). Without
  // it (and pre-FORCE), the table-owner role bypassed RLS and the count was
  // global; with it (and FORCE), even a future RLS regression can't re-leak.
  const countMembers = async (req: any, db2: Database): Promise<number> => {
    const wsId = req?.params?.id;
    const r = await db2.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM workspace.workspace_members WHERE workspace_id = $1',
      [wsId]
    );
    return parseInt(r.rows[0]?.n ?? '0', 10);
  };
  // next-UX P1 (spaces) — rejectPersonalMemberWrite (after `scoped` so the kind read
  // is RLS-admitted) 409s if the target is a personal space: a private home stays
  // single-member forever. Placed BEFORE the seat-quota gate — immutability is a hard
  // structural rule, not a plan limit.
  router.post('/workspaces/:id/members', authMiddleware, admin, humanOnly, scoped, active, limitWriteByWorkspace,
    rejectPersonalMemberWrite(db),
    requireQuota(db, 'max_seats', countMembers, {
      statusCode: 402, type: 'plan-limit', title: 'Plan limit reached',
    }),
    (req, res) => membershipController.addMember(req as any, res));
  router.patch('/workspaces/:id/members/:principalId', authMiddleware, admin, humanOnly, scoped, active, (req, res) => membershipController.changeRole(req as any, res));
  router.delete('/workspaces/:id/members/:principalId', authMiddleware, admin, humanOnly, scoped, active, (req, res) => membershipController.removeMember(req as any, res));
  // AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — agent PROPOSES a membership change: invite (email) /
  // change_role / remove (member floor; agent-only inside → holds a member.manage approval an admin commits).
  router.post('/workspaces/:id/members/request', authMiddleware, member, scoped, active, (req, res) => membershipController.requestMembershipChange(req as any, res));
  // AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — agent PROPOSES a workspace settings change
  // (name/description). Member floor; AGENT-ONLY inside → holds a workspace.update approval an admin/owner
  // commits (the executor calls workspaceRepository.update). Humans keep PUT /workspaces/:id. Inline because
  // WorkspaceController is Container-wired (can't add a db/approvals dep without editing the shared Container).
  router.post('/workspaces/:id/settings/request', authMiddleware, member, scoped, active, async (req, res) => {
    const r = req as any;
    if (!r.principal || !r.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    if (r.principal.type !== 'agent') { res.status(403).json(ApiResponse.forbiddenProblem('humans update workspace settings via PUT /workspaces/:id; this path is for agent proposals', req.path)); return; }
    const name = typeof r.body?.name === 'string' ? r.body.name.trim() : undefined;
    const description = typeof r.body?.description === 'string' ? r.body.description.trim() : undefined;
    if (name === undefined && description === undefined) { res.status(422).json(ApiResponse.validationProblem('provide `name` and/or `description`', req.path, [])); return; }
    if (name !== undefined && (name.length < 1 || name.length > 120)) { res.status(422).json(ApiResponse.validationProblem('`name` must be 1–120 characters', req.path, [])); return; }
    const fields: Record<string, unknown> = {};
    if (name !== undefined) fields.name = name;
    if (description !== undefined) fields.description = description;
    const riskCategory = riskCategoryForActionKind('workspace.update')!; // 'access'
    const summary = `Update workspace settings (${Object.keys(fields).join(', ')})`;
    const action: TypedAction = { kind: 'workspace.update', input: fields, summary };
    try {
      const record = await new ActionApprovalRepository(db).create({
        workspaceId: r.ctx.workspaceId, requesterId: r.principal.id, action, riskCategory, gateLevel: 'approval', evidence: { summary }, expiresAt: approvalExpiry(),
      });
      res.status(202).json(ApiResponse.success({ status: 'held', approvalId: record.id, riskCategory }));
    } catch { res.status(500).json(ApiResponse.internalServerProblem('Failed to propose workspace update', req.path)); }
  });

  // Pending token-invites management (admin-gated, scoped for RLS). Powers the
  // MembersPage "Pending invitations" panel — list/copy-link/resend/revoke for
  // invitees who don't have an account yet. Without these a token invite is
  // invisible after creation. List is a read; resend/revoke are writes (active +
  // rate-limited).
  router.get('/workspaces/:id/invites', authMiddleware, admin, humanOnly, scoped, (req, res) => membershipController.listInvites(req as any, res));
  router.delete('/workspaces/:id/invites/:token', authMiddleware, admin, humanOnly, scoped, active, limitWriteByWorkspace, (req, res) => membershipController.revokeInvite(req as any, res));
  router.post('/workspaces/:id/invites/:token/resend', authMiddleware, admin, humanOnly, scoped, active, limitWriteByWorkspace, (req, res) => membershipController.resendInvite(req as any, res));

  // D45 — per-workspace member context prefs (self-scope). Member gate (any member
  // can read/write their OWN prefs); no principal id in the path = no surveillance
  // surface (§5 governance floor). Resolved-at-write via PUT (no PATCH merge).
  router.get('/workspaces/:id/members/me/context-prefs', authMiddleware, member, scoped, (req, res) => memberContextController.getMyPrefs(req as any, res));
  router.put('/workspaces/:id/members/me/context-prefs', authMiddleware, member, scoped, active, limitWriteByPrincipal, (req, res) => memberContextController.putMyPrefs(req as any, res));
  // gaps/12 A1 — the member stamps themselves oriented (starter-card dismiss). Idempotent;
  // self-scope by shape like every /members/me surface.
  router.post('/workspaces/:id/members/me/onboarded', authMiddleware, member, scoped, active, limitWriteByPrincipal, (req, res) => memberContextController.markMeOnboarded(req as any, res));
  // gaps/12 A2 — the setup wizard's exit reports {templateKind, goalSeeded}; the notifier folds
  // it into the Oracle's intake as a context update. Human-only (the wizard IS a human surface);
  // msg-id dedup makes a double-fire harmless.
  router.post('/workspaces/:id/onboarding/handoff', authMiddleware, member, humanOnly, scoped, active, limitWriteByPrincipal, (req, res) => memberContextController.postOnboardingHandoff(req as any, res));
  // gaps/12 A2 — the five PRODUCT-ONBOARDING §5 activation signals, read live per workspace.
  // Admin-gated operator analytics (a GET — intentionally not behind `active`).
  router.get('/workspaces/:id/onboarding/funnel', authMiddleware, admin, humanOnly, scoped, (req, res) => memberContextController.getActivationFunnel(req as any, res));

  // GDPR member-self export — right-to-portability at member granularity.
  // Workspace-wide export is owner-only (below); this is what's stored about ME.
  router.get('/workspaces/:id/members/me/export', authMiddleware, member, humanOnly, scoped, (req, res) => memberContextController.exportMyMembership(req as any, res));

  // WS7 §2.6/§2.7 (D44/D46/D47) — the Oracle's member-context tool surface.
  // Reading another member's context (path carries an explicit :principalId)
  // requires owner-role — the route enforces; the controller is also defensive
  // (compares :principalId vs req.principal.id for the audit path). Writes
  // (model/starter/nudge) are admin-role at the route layer (the actor check —
  // oracle vs member self-retune — happens in the controller body since the
  // capability registry pins those to oracle-actor).
  //
  // The /me/context self-read alias (D44 own-context — always allowed) lives
  // BEFORE the :principalId route so Express routes the literal "me" path here
  // instead of trying to match it as a uuid — and the controller resolves the
  // principal id from req.principal so path tampering can't spoof another
  // member.
  router.get('/workspaces/:id/members/me/context', authMiddleware, member, scoped, (req, res) => memberContextEngineController.getMyContext(req as any, res));
  router.get('/workspaces/:id/members/:principalId/context', authMiddleware, owner, humanOnly, scoped, (req, res) => memberContextEngineController.getContext(req as any, res));
  router.post('/workspaces/:id/members/:principalId/context/model', authMiddleware, admin, humanOnly, scoped, active, limitWriteByPrincipal, (req, res) => memberContextEngineController.updateModel(req as any, res));
  router.post('/workspaces/:id/members/:principalId/context/starter', authMiddleware, admin, humanOnly, scoped, active, limitWriteByPrincipal, (req, res) => memberContextEngineController.assembleStarter(req as any, res));
  router.post('/workspaces/:id/members/:principalId/context/nudge', authMiddleware, admin, humanOnly, scoped, active, limitWriteByPrincipal, (req, res) => memberContextEngineController.nudge(req as any, res));

  // WS-ISO PR6a — GDPR primitives. Owner-gated (workspace.delete is the human-only
  // floor); export returns a JSON snapshot; erase hard-deletes + cascades.
  router.get('/workspaces/:id/export', authMiddleware, owner, humanOnly, primitiveTag('workspace.delete'), scoped, (req, res) => gdprController.exportWorkspace(req as any, res));
  router.post('/workspaces/:id/erase', authMiddleware, owner, humanOnly, primitiveTag('workspace.delete'), scoped, limitEraseByWorkspace, (req, res) => gdprController.eraseWorkspace(req as any, res));

  return router;
}
