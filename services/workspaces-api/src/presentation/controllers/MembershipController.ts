// 🔴 PRESENTATION LAYER - Workspace Membership Controller (D7 multi-owner).
//
// HTTP surface for the workspace_members table: list / invite / change role / remove.
// Admin role gate (member.invite / .change_role / .remove from the parity contract);
// the human-only floor "remove last owner" returns 409 with a clear message.

import { Response } from 'express';
import { randomBytes } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest, sendTemplated, Database, approvalExpiry, riskCategoryForActionKind, type TypedAction } from '@nomik/platform';
import { ActionApprovalRepository } from '../../modules/approvals/ActionApprovalRepository';
import type { Logger } from 'winston';
import { LastOwnerRemovalError } from '@infrastructure/repositories/PostgresMembershipRepository';
import type { MembershipRepository, MemberRole } from '../../domain/repositories/MembershipRepository';
import type { InvitationRepository } from '../../domain/repositories/InvitationRepository';
import type { AuditLogService } from '../../modules/audit';
import { AUDIT_PRIMITIVES } from '../../modules/audit';
import appConfig from '@config/environment';

const ROLES: MemberRole[] = ['owner', 'admin', 'member'];
const INVITE_TTL_DAYS = 7;

// Role rank for the grant-ceiling check (owner ⊇ admin ⊇ member). An actor may
// never grant/mint a role strictly ABOVE their own: only an owner can grant
// `owner`; an admin can grant at most `admin`. Mirrors @nomik/platform ROLE_RANK.
const ROLE_RANK: Record<MemberRole, number> = { member: 1, admin: 2, owner: 3 };

// Two link shapes:
//   inviteLink(workspaceId)   — existing-user path: jumps straight into the
//                               workspace; user is already authenticated.
//   acceptInviteLink(token)   — new-user / token-bearing path: lands on the
//                               public AcceptInvitePage, which handles signup
//                               or login then calls /v1/invites/:token/accept.
const APP_URL = () => appConfig.appUrl; // trailing slash already stripped by the config layer
const inviteLink = (workspaceId: string): string =>
  `${APP_URL()}/workspaces/${encodeURIComponent(workspaceId)}`;
const acceptInviteLink = (token: string): string =>
  `${APP_URL()}/invites/${encodeURIComponent(token)}`;
// Reply-To routes back to a real human mailbox (Cloudflare Email Routing on
// the apex), not the transactional-only send.* subdomain.
const REPLY_TO = appConfig.email.replyTo;

// URL-safe base64 token, 32 random bytes (~43 chars). Crypto-random — not
// guessable. Matches the schema's TEXT PK in migration 100.
function newInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export class MembershipController {
  constructor(
    private readonly members: MembershipRepository,
    private readonly logger: Logger,
    private readonly audit: AuditLogService,
    private readonly db: Database,
    private readonly invitations: InvitationRepository,
    private readonly generalChannel: import('@infrastructure/nats/WorkspaceGeneralChannel').WorkspaceGeneralChannel
  ) {}

  // Fire-and-forget email dispatch. Failures are logged but never propagate —
  // a transient SMTP blip must not break the membership API response. The
  // "no active session in the workspace" guard from the spec is approximated
  // by passing `kind: 'invite'` only when the repo returns created=true.
  // `invite-token` is the new-user path (link points at AcceptInvitePage);
  // `invite` is the existing-user path (link points at the workspace).
  private async dispatchEmail(
    kind: 'invite' | 'invite-token' | 'owner-promotion',
    email: string,
    workspaceIdOrToken: string,
    role: MemberRole,
    idempotencyKey?: string
  ): Promise<void> {
    try {
      if (kind === 'invite-token') {
        await sendTemplated({
          to: email,
          template: 'workspace-invite-token',
          props: {
            role,
            acceptUrl: acceptInviteLink(workspaceIdOrToken),
            ttlDays: INVITE_TTL_DAYS
          },
          replyTo: REPLY_TO,
          // Default key dedupes a retry storm of the *initial* send. A resend
          // (same token, by design) MUST pass its own key — otherwise it collides
          // with the original 24h dedup window and the email is silently dropped.
          idempotencyKey: idempotencyKey ?? `invite-token:${workspaceIdOrToken}`
        });
        return;
      }
      if (kind === 'invite') {
        await sendTemplated({
          to: email,
          template: 'workspace-invite-existing',
          props: { role, workspaceUrl: inviteLink(workspaceIdOrToken) },
          replyTo: REPLY_TO
        });
      } else {
        await sendTemplated({
          to: email,
          template: 'owner-promotion',
          props: { workspaceUrl: inviteLink(workspaceIdOrToken) },
          replyTo: REPLY_TO
        });
      }
    } catch (err: any) {
      this.logger.warn('Membership email dispatch failed', { kind, workspaceIdOrToken, email, error: err.message });
    }
  }

  async listMembers(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const rows = await this.members.listMembers(workspaceId);
      res.status(200).json(ApiResponse.success({ members: rows }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to list members', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list members', req.path, requestId));
    }
  }

  // next-UX P1 (spaces, frame 06) — GET /v1/members. The caller's CROSS-space people directory
  // (every human they share a team/org space with). NOT workspace-scoped: keyed on the caller's
  // principal id, not req.ctx.workspaceId. The privacy invariant (hasPrivateSpace boolean, never the
  // personal ws id) is enforced in the SECURITY DEFINER fn the repo delegates to.
  async listDirectory(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const principalId = req.principal?.id;
      if (!principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const members = await this.members.listDirectory(principalId);
      res.status(200).json(ApiResponse.success({ members }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to list member directory', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list member directory', req.path, requestId));
    }
  }

  async addMember(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
      const role = (req.body?.role as MemberRole) ?? 'member';
      const errors: any[] = [];
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push({ field: 'email', message: 'valid email required', code: 'INVALID_VALUE', value: email });
      }
      if (!ROLES.includes(role)) {
        errors.push({ field: 'role', message: 'role must be owner|admin|member', code: 'INVALID_VALUE', value: role });
      }
      if (errors.length) {
        res.status(422).json(ApiResponse.validationProblem('Invalid member payload', req.path, errors, requestId));
        return;
      }
      // Grant ceiling — an admin may never add/invite a role strictly above their
      // own (only an owner can mint `owner`). Without this the admin-gated route
      // lets an admin seed a new owner and inherit owner-only powers by proxy.
      const actorRole = req.membership?.role;
      if (!actorRole || ROLE_RANK[role] > ROLE_RANK[actorRole]) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem(
          `You may not grant a role above your own (${actorRole ?? 'unknown'}).`, req.path, requestId));
        return;
      }

      try {
        const result = await this.members.addHumanMember(workspaceId, email, role);
        void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_ADD, ctx: { targetPrincipalId: result.principalId, targetUserId: result.userId, email, role } });
        if (result.created) void this.dispatchEmail('invite', email, workspaceId, role);
        // They're a member now — drop any stale pending token for this email so
        // it doesn't show as a phantom "pending invitation" alongside them.
        this.invitations.revokeByEmail(workspaceId, email).catch((err) =>
          this.logger.warn('addMember: failed to clear pending invite for new member', { email, error: err?.message }));
        // Slack-faithful #general — every new member is auto-added. Best-effort:
        // the membership PG row is already the source of truth; a chat-meta
        // failure is logged not raised.
        void this.generalChannel.addToGeneral(workspaceId, result.principalId, 'human');
        res.status(201).json(ApiResponse.success({
          memberId: result.memberId,
          principalId: result.principalId,
          userId: result.userId,
          role,
          pending: false,
        }, requestId));
        return;
      } catch (error: any) {
        // NEXT-3 Surface 4: when the invitee doesn't have an account yet, pivot
        // to the email-token invite flow instead of returning 404. Create a
        // pending invitation row + send the token-bearing email; the invitee
        // signs up via the AcceptInvitePage and POST /v1/invites/:token/accept.
        if (typeof error.message !== 'string' || !error.message.startsWith('No active user with email')) {
          throw error;
        }
        const inviterPrincipalId = req.principal?.id;
        if (!inviterPrincipalId) {
          // Shouldn't reach — admin gate above sets req.principal. Defensive.
          res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
          return;
        }
        const token = newInviteToken();
        const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
        // workspaceContext middleware already bound the GUC on req.db; the
        // INSERT below uses the SAME connection so RLS admits it.
        const invite = await this.invitations.createPending({
          token, workspaceId, email, role,
          invitedByPrincipalId: inviterPrincipalId,
          expiresAt,
        });
        void this.dispatchEmail('invite-token', email, token, role);
        void this.audit.emit({
          workspaceId, principalId: inviterPrincipalId,
          primitive: AUDIT_PRIMITIVES.MEMBER_ADD,
          ctx: { via: 'invite-token', email, role, tokenPrefix: token.slice(0, 8), expiresAt: invite.expiresAt.toISOString() },
        });
        res.status(202).json(ApiResponse.success({
          pending: true,
          invitedEmail: email,
          role,
          expiresAt: invite.expiresAt.toISOString(),
        }, requestId));
        return;
      }
    } catch (error: any) {
      const workspaceId = req.ctx?.workspaceId;
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_ADD, ctx: { email: String(req.body?.email || ''), error: error.message }, outcome: 'error' });
      this.logger.error('Failed to add member', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to add member', req.path, requestId));
    }
  }

  // ── Pending invitations (token invites awaiting acceptance) ──────────────
  // These power the MembersPage "Pending invitations" panel so an admin can
  // see/copy/resend/revoke invites for people who don't have an account yet —
  // otherwise a token invite is invisible until the invitee signs up.

  /** GET /v1/workspaces/:id/invites — pending (unaccepted, unexpired) invites.
   *  Returns the token + a ready-to-share acceptUrl. The caller is already a
   *  workspace admin (gate at the route), so disclosing the token they created
   *  is fine — they need it to share the link when email doesn't reach. */
  async listInvites(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const pending = await this.invitations.listPending(workspaceId);
      res.status(200).json(ApiResponse.success({
        invites: pending.map((p) => ({
          token: p.token,
          email: p.email,
          role: p.role,
          invitedByPrincipalId: p.invitedByPrincipalId,
          createdAt: p.createdAt.toISOString(),
          expiresAt: p.expiresAt.toISOString(),
          acceptUrl: acceptInviteLink(p.token),
        })),
      }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to list invites', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list invitations', req.path, requestId));
    }
  }

  /** DELETE /v1/workspaces/:id/invites/:token — revoke a pending invite. */
  async revokeInvite(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const token = req.params.token;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      if (!token || token.length < 16) {
        res.status(422).json(ApiResponse.validationProblem('Invalid token', req.path,
          [{ field: 'token', message: 'token required', code: 'INVALID_VALUE', value: token }], requestId));
        return;
      }
      const revoked = await this.invitations.revoke(workspaceId, token);
      if (!revoked) {
        res.status(404).json(ApiResponse.notFoundProblem('Invitation', token.slice(0, 8), req.path, requestId));
        return;
      }
      void this.audit.emit({
        workspaceId, principalId: req.principal?.id ?? null,
        primitive: AUDIT_PRIMITIVES.MEMBER_ADD,
        ctx: { via: 'invite-revoke', tokenPrefix: token.slice(0, 8) }, outcome: 'denied',
      });
      res.status(200).json(ApiResponse.success({ revoked: true }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to revoke invite', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to revoke invitation', req.path, requestId));
    }
  }

  /** POST /v1/workspaces/:id/invites/:token/resend — re-send the invite email
   *  for an existing pending token (no new token minted, expiry unchanged). */
  async resendInvite(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const token = req.params.token;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const invite = await this.invitations.getPending(workspaceId, token);
      if (!invite) {
        res.status(404).json(ApiResponse.notFoundProblem('Invitation', (token ?? '').slice(0, 8), req.path, requestId));
        return;
      }
      // Per-resend idempotency key: a coarse 10s bucket absorbs a double-click
      // on the Resend button, but never collides with the original send's key,
      // so a deliberate resend always re-delivers.
      void this.dispatchEmail('invite-token', invite.email, invite.token, invite.role,
        `invite-resend:${invite.token}:${Math.floor(Date.now() / 10_000)}`);
      void this.audit.emit({
        workspaceId, principalId: req.principal?.id ?? null,
        primitive: AUDIT_PRIMITIVES.MEMBER_ADD,
        ctx: { via: 'invite-resend', email: invite.email, tokenPrefix: invite.token.slice(0, 8) },
      });
      res.status(200).json(ApiResponse.success({
        resent: true,
        invitedEmail: invite.email,
        role: invite.role,
        expiresAt: invite.expiresAt.toISOString(),
      }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to resend invite', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to resend invitation', req.path, requestId));
    }
  }

  async changeRole(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.params.principalId;
      const role = req.body?.role as MemberRole;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      if (!ROLES.includes(role)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid role', req.path,
          [{ field: 'role', message: 'role must be owner|admin|member', code: 'INVALID_VALUE', value: role }], requestId));
        return;
      }
      // Forbid self-targeted role changes — an admin must not edit their OWN row
      // (the self-escalation lever). Reassigning yourself goes through another owner.
      if (req.principal?.id && req.principal.id === principalId) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem('You may not change your own role.', req.path, requestId));
        return;
      }
      // Grant ceiling — an actor may never promote anyone to a role strictly above
      // their own (only an owner can grant `owner`). Admin-gated route + this clamp
      // = an admin can grant at most `admin`.
      const actorRole = req.membership?.role;
      if (!actorRole || ROLE_RANK[role] > ROLE_RANK[actorRole]) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem(
          `You may not grant a role above your own (${actorRole ?? 'unknown'}).`, req.path, requestId));
        return;
      }
      const result = await this.members.changeRole(workspaceId, principalId, role);
      if (!result) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', principalId, req.path, requestId));
        return;
      }
      const { member: updated, previousRole } = result;
      void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_CHANGE_ROLE, ctx: { targetPrincipalId: principalId, role, previousRole } });
      // Owner-promotion email fires only on a REAL promotion — idempotent
      // owner→owner PUTs (re-asserting the role) stay silent.
      if (role === 'owner' && previousRole !== 'owner' && updated.email) void this.dispatchEmail('owner-promotion', updated.email, workspaceId, role);
      res.status(200).json(ApiResponse.success({ member: updated }, requestId));
    } catch (error: any) {
      const workspaceId = req.ctx?.workspaceId;
      if (error instanceof LastOwnerRemovalError) {
        if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_CHANGE_ROLE, ctx: { targetPrincipalId: req.params.principalId, role: req.body?.role, reason: 'last-owner-floor' }, outcome: 'denied' });
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(409).json(ApiResponse.problemDetails('last-owner', 'Last Owner Floor', 409, error.message, req.path, { requestId }));
        return;
      }
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_CHANGE_ROLE, ctx: { targetPrincipalId: req.params.principalId, error: error.message }, outcome: 'error' });
      this.logger.error('Failed to change member role', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to change role', req.path, requestId));
    }
  }

  async removeMember(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.params.principalId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const removed = await this.members.removeMember(workspaceId, principalId);
      if (!removed) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', principalId, req.path, requestId));
        return;
      }
      // Slack-faithful #general — best-effort drop from the persisted member
      // list. The membership PG row is already deleted; the chat-meta drop is
      // just keeping #general's list in sync (lazy-create re-seeds from
      // workspace_members on the next listChannels regardless).
      void this.generalChannel.removeFromGeneral(workspaceId, principalId);
      void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_REMOVE, ctx: { targetPrincipalId: principalId } });
      res.status(200).json(ApiResponse.success({ removed: true }, requestId));
    } catch (error: any) {
      const workspaceId = req.ctx?.workspaceId;
      if (error instanceof LastOwnerRemovalError) {
        if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_REMOVE, ctx: { targetPrincipalId: req.params.principalId, reason: 'last-owner-floor' }, outcome: 'denied' });
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(409).json(ApiResponse.problemDetails('last-owner', 'Last Owner Floor', 409, error.message, req.path, { requestId }));
        return;
      }
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.MEMBER_REMOVE, ctx: { targetPrincipalId: req.params.principalId, error: error.message }, outcome: 'error' });
      this.logger.error('Failed to remove member', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to remove member', req.path, requestId));
    }
  }

  // POST /v1/workspaces/:id/members/request  { op: 'change_role' | 'remove', principalId, role? }
  // AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B). Agent-callable (member floor); AGENT-ONLY inside.
  // A membership change is org-class → it HOLDS a member.manage approval an admin commits;
  // ActionApprovalService's executor then applies it: change_role/remove are clean repo calls (last-owner
  // floor enforced in the repo); invite goes through the shared applyMemberInvite (a parallel impl of
  // addMember's add-or-invite + email, to unify with addMember once Container.ts is free). Humans keep
  // the admin-gated POST/PATCH/DELETE member routes.
  async requestMembershipChange(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!req.principal || !workspaceId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
    if (req.principal.type !== 'agent') {
      res.status(403).json(ApiResponse.forbiddenProblem('membership changes by a human go through the admin-gated member routes; this path is for agent proposals', req.path, requestId)); return;
    }
    const body = (req.body ?? {}) as { op?: string; principalId?: string; role?: string; email?: string };
    const op = body.op === 'remove' ? 'remove' : body.op === 'change_role' ? 'change_role' : body.op === 'invite' ? 'invite' : '';
    if (!op) { res.status(422).json(ApiResponse.validationProblem('`op` must be invite | change_role | remove', req.path, [], requestId)); return; }
    let input: Record<string, unknown>; let summary: string;
    if (op === 'invite') {
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { res.status(422).json(ApiResponse.validationProblem('a valid `email` is required', req.path, [], requestId)); return; }
      const role: MemberRole = ROLES.includes(body.role as MemberRole) ? (body.role as MemberRole) : 'member';
      input = { op, email, role }; summary = `Invite ${email} as ${role}`;
    } else {
      const targetPrincipalId = typeof body.principalId === 'string' ? body.principalId.trim() : '';
      if (!targetPrincipalId) { res.status(422).json(ApiResponse.validationProblem('`principalId` is required', req.path, [], requestId)); return; }
      if (op === 'change_role') {
        if (!ROLES.includes(body.role as MemberRole)) { res.status(422).json(ApiResponse.validationProblem('`role` must be owner|admin|member', req.path, [], requestId)); return; }
        input = { op, principalId: targetPrincipalId, role: body.role }; summary = `Change member ${targetPrincipalId} role to ${body.role}`;
      } else {
        input = { op, principalId: targetPrincipalId }; summary = `Remove member ${targetPrincipalId}`;
      }
    }
    const riskCategory = riskCategoryForActionKind('member.manage')!; // 'org'
    const action: TypedAction = { kind: 'member.manage', input, summary };
    try {
      const record = await new ActionApprovalRepository(this.db).create({
        workspaceId, requesterId: req.principal.id, action, riskCategory, gateLevel: 'approval', evidence: { summary }, expiresAt: approvalExpiry(),
      });
      res.status(202).json(ApiResponse.success({ status: 'held', approvalId: record.id, riskCategory }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to request membership change', { error: error.message, requestId, op });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to request membership change', req.path, requestId));
    }
  }
}
