// 🔴 PRESENTATION LAYER — organization tier (next-UX P5). /v1/organizations/* — create an org, list
// the ones you belong to, read one + its members, add members. accounts-api has no RLS, so access is
// MEMBERSHIP-SCOPED in the controller + repo: a non-member gets 404 (the org's existence isn't
// revealed); adding members is owner/admin-gated. `org_id` is metadata only — no workspace/NATS scope.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, sendTemplated } from '@nomik/platform';
import config from '@config/environment';
import type { Logger } from 'winston';
import type { AuthenticatedRequest } from '@presentation/controllers/AuthController';
import type { OrganizationRepository } from '@domain/repositories/OrganizationRepository';
import { ORG_ROLES, type OrgRole } from '@domain/entities/Organization';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class OrganizationController {
  constructor(
    private readonly orgs: OrganizationRepository,
    private readonly logger: Logger,
  ) {}

  createOrg = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { name } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !name.trim()) { res.status(422).json(ApiResponse.validationProblem('`name` is required', req.originalUrl, [], requestId)); return; }
      if (name.length > 255) { res.status(422).json(ApiResponse.validationProblem('`name` must be <= 255 characters', req.originalUrl, [], requestId)); return; }
      const org = await this.orgs.create(name.trim(), userId);
      res.status(201).json(ApiResponse.success({ organization: org }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to create organization', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create organization', req.originalUrl, requestId));
    }
  };

  listMyOrgs = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      // ACTIVE orgs + the LAZY solo-orgs the caller could turn on (the org-home "turn on" section) — one
      // round-trip for the whole page.
      const [organizations, promotable] = await Promise.all([
        this.orgs.listForUser(userId),
        this.orgs.listPromotableForUser(userId),
      ]);
      res.status(200).json(ApiResponse.success({ organizations, promotable }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to list organizations', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list organizations', req.originalUrl, requestId));
    }
  };

  // The lazy-org tipping-point (frame 02 + B's OrgTippingPointPrompt): turn a solo-org into a real,
  // managed org. OWNER-only (a solo-org's sole member IS its owner; non-member 404, plain member/admin
  // 403 — promotion is an ownership act). Optionally renames in the same write. Idempotent: re-promoting
  // an already-active org just (optionally) renames.
  promoteOrg = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { name } = (req.body ?? {}) as Record<string, unknown>;
      let newName: string | null = null;
      if (name !== undefined && name !== null) {
        if (typeof name !== 'string' || !name.trim()) { res.status(422).json(ApiResponse.validationProblem('`name` must be a non-empty string when provided', req.originalUrl, [], requestId)); return; }
        if (name.length > 255) { res.status(422).json(ApiResponse.validationProblem('`name` must be <= 255 characters', req.originalUrl, [], requestId)); return; }
        newName = name.trim();
      }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner may turn on the organization', req.originalUrl, requestId)); return; }
      const org = await this.orgs.promote(req.params.orgId, newName);
      if (!org) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      res.status(200).json(ApiResponse.success({ organization: org }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to promote organization', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to promote organization', req.originalUrl, requestId));
    }
  };

  getOrg = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const org = await this.orgs.getForUser(req.params.orgId, userId);
      if (!org) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      // The caller's role rides along (resolved in the same getForUser row) so the client can gate
      // owner/admin-only affordances (rename, remove) — no second principalOf + roleOfUser round-trip.
      res.status(200).json(ApiResponse.success({ organization: org, role: org.myRole ?? null }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get organization', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get organization', req.originalUrl, requestId));
    }
  };

  listMembers = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      // Membership-scoped — only a member sees the roster (non-member → 404, existence not revealed).
      const role = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!role) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      const members = await this.orgs.listMembers(req.params.orgId, userId);
      res.status(200).json(ApiResponse.success({ members }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to list organization members', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list organization members', req.originalUrl, requestId));
    }
  };

  addMember = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { principalId, role } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof principalId !== 'string' || !UUID_RE.test(principalId)) { res.status(422).json(ApiResponse.validationProblem('`principalId` must be a uuid', req.originalUrl, [], requestId)); return; }
      let memberRole: OrgRole = 'member';
      if (role !== undefined) {
        if (typeof role !== 'string' || !ORG_ROLES.includes(role as OrgRole)) { res.status(422).json(ApiResponse.validationProblem(`\`role\` must be one of: ${ORG_ROLES.join(', ')}`, req.originalUrl, [], requestId)); return; }
        memberRole = role as OrgRole;
      }
      // Owner/admin-gated. A non-member gets 404 (don't reveal); a plain member gets 403.
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner' && callerRole !== 'admin') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner or admin may add members', req.originalUrl, requestId)); return; }
      const member = await this.orgs.addMember(req.params.orgId, principalId, memberRole);
      res.status(201).json(ApiResponse.success({ member }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to add organization member', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to add organization member', req.originalUrl, requestId));
    }
  };

  // Invite an EXISTING user to the org by email (frame 02 — the member-growth path; addMember is the
  // low-level by-principal form). Owner/admin-gated (non-member 404, plain member 403 — same as addMember).
  // 404 ORG_INVITE_NO_USER when no account matches (the lean invite is for existing users; pending-token
  // invites for not-yet-users are a follow-up).
  inviteMember = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { email, role } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof email !== 'string' || !EMAIL_RE.test(email.trim())) { res.status(422).json(ApiResponse.validationProblem('`email` must be a valid email address', req.originalUrl, [], requestId)); return; }
      let memberRole: OrgRole = 'member';
      if (role !== undefined) {
        if (typeof role !== 'string' || !ORG_ROLES.includes(role as OrgRole)) { res.status(422).json(ApiResponse.validationProblem(`\`role\` must be one of: ${ORG_ROLES.join(', ')}`, req.originalUrl, [], requestId)); return; }
        memberRole = role as OrgRole;
      }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner' && callerRole !== 'admin') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner or admin may invite members', req.originalUrl, requestId)); return; }
      const result = await this.orgs.addMemberByEmail(req.params.orgId, email.trim(), memberRole);
      if (result.status === 'no_such_user') {
        // No account yet → mint a pending token-bearing invite they accept after signing up.
        const invite = await this.orgs.createInvite(req.params.orgId, email.trim(), memberRole, userId);
        // Best-effort email with the accept link (non-fatal — the inviter still gets the link in the
        // response to share manually; dev-console logs it, Resend sends it in prod).
        try {
          await sendTemplated({
            to: email.trim(),
            template: 'org-invite-token',
            props: {
              orgName: invite.orgName,
              role: memberRole,
              acceptUrl: `${config.appUrl}/organizations?invite=${encodeURIComponent(invite.token)}`,
              ttlDays: 7,
            },
            replyTo: config.email.replyTo,
            idempotencyKey: `org-invite-token:${invite.token}`,
          });
        } catch (err: any) {
          this.logger.warn('org invite email dispatch failed', { orgId: req.params.orgId, error: err.message, requestId });
        }
        res.status(201).json(ApiResponse.success({ pending: true, token: invite.token, expiresAt: invite.expiresAt }, requestId));
        return;
      }
      res.status(201).json(ApiResponse.success({ member: result.member }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to invite organization member', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to invite member', req.originalUrl, requestId));
    }
  };

  // PUBLIC lookup of a pending invite by token (the accept page renders org name + role + the bound email
  // + state before the invitee signs in). The unguessable token is the capability — no auth, no leak.
  lookupInvite = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const token = String(req.params.token || '');
      if (token.length < 16) { res.status(422).json(ApiResponse.validationProblem('invalid invite token', req.originalUrl, [], requestId)); return; }
      const invite = await this.orgs.lookupInvite(token);
      if (!invite) { res.status(404).json(ApiResponse.notFoundProblem('invitation', token.slice(0, 8) + '…', req.originalUrl, requestId)); return; }
      res.status(200).json(ApiResponse.success({ invite: { orgName: invite.orgName, role: invite.role, email: invite.email, expiresAt: invite.expiresAt, expired: invite.expired, accepted: invite.accepted } }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to look up invite', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to look up invite', req.originalUrl, requestId));
    }
  };

  // Accept a pending invite (authenticated). The caller's email must match the invite's (it's bound to the
  // address it was sent to — 403 otherwise), then they join the org + the invite is marked accepted.
  acceptInvite = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const token = String(req.params.token || '');
      if (token.length < 16) { res.status(422).json(ApiResponse.validationProblem('invalid invite token', req.originalUrl, [], requestId)); return; }
      const result = await this.orgs.acceptInvite(token, userId);
      switch (result.status) {
        case 'accepted': res.status(200).json(ApiResponse.success({ orgId: result.orgId }, requestId)); return;
        case 'not_found': res.status(404).json(ApiResponse.notFoundProblem('invitation', token.slice(0, 8) + '…', req.originalUrl, requestId)); return;
        case 'expired': res.status(410).json(ApiResponse.problemDetails('org-invite-expired', 'Gone', 410, 'This invitation has expired.', req.originalUrl, { code: 'ORG_INVITE_EXPIRED', requestId })); return;
        case 'already_accepted': res.status(409).json(ApiResponse.problemDetails('org-invite-accepted', 'Conflict', 409, 'This invitation has already been accepted.', req.originalUrl, { code: 'ORG_INVITE_ACCEPTED', requestId })); return;
        case 'email_mismatch': res.status(403).json(ApiResponse.forbiddenProblem('this invitation was sent to a different email address', req.originalUrl, requestId)); return;
        case 'no_principal': res.status(403).json(ApiResponse.forbiddenProblem('your account cannot accept invitations', req.originalUrl, requestId)); return;
      }
    } catch (error: any) {
      this.logger.error('Failed to accept invite', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to accept invite', req.originalUrl, requestId));
    }
  };

  // The org tipping-point (frame 02): attach an existing workspace to this org. Owner/admin-gated on the
  // org (a non-member gets 404, a plain member 403 — same as addMember); the repo's SECDEF fn ADDITIONALLY
  // enforces that the caller OWNS the workspace, so a null result ⇒ not-your-workspace (defense in depth —
  // the fn is the authority even if this pre-check were ever bypassed).
  attachWorkspace = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { workspaceId } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId)) { res.status(422).json(ApiResponse.validationProblem('`workspaceId` must be a uuid', req.originalUrl, [], requestId)); return; }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner' && callerRole !== 'admin') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner or admin may attach workspaces', req.originalUrl, requestId)); return; }
      const attachedOrgId = await this.orgs.attachWorkspace(req.params.orgId, workspaceId, userId);
      if (!attachedOrgId) { res.status(403).json(ApiResponse.forbiddenProblem('you can only attach a workspace you own', req.originalUrl, requestId)); return; }
      res.status(200).json(ApiResponse.success({ orgId: attachedOrgId, workspaceId }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to attach workspace to organization', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to attach workspace', req.originalUrl, requestId));
    }
  };

  // Rename the org. Owner/admin-gated (non-member 404, plain member 403 — same gate as addMember).
  renameOrg = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { name } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !name.trim()) { res.status(422).json(ApiResponse.validationProblem('`name` is required', req.originalUrl, [], requestId)); return; }
      if (name.length > 255) { res.status(422).json(ApiResponse.validationProblem('`name` must be <= 255 characters', req.originalUrl, [], requestId)); return; }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner' && callerRole !== 'admin') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner or admin may rename the organization', req.originalUrl, requestId)); return; }
      const org = await this.orgs.rename(req.params.orgId, name.trim());
      if (!org) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      res.status(200).json(ApiResponse.success({ organization: org }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to rename organization', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to rename organization', req.originalUrl, requestId));
    }
  };

  // Remove a member. Owner/admin-gated; refuses to remove the LAST owner (409 — that would orphan the org).
  removeMember = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { principalId } = req.params;
      if (!UUID_RE.test(principalId)) { res.status(422).json(ApiResponse.validationProblem('`principalId` must be a uuid', req.originalUrl, [], requestId)); return; }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner' && callerRole !== 'admin') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner or admin may remove members', req.originalUrl, requestId)); return; }
      const outcome = await this.orgs.removeMember(req.params.orgId, principalId);
      if (outcome === 'not_found') { res.status(404).json(ApiResponse.notFoundProblem('member', principalId, req.originalUrl, requestId)); return; }
      if (outcome === 'last_owner') { res.status(409).json(ApiResponse.problemDetails('org-last-owner', 'Conflict', 409, 'cannot remove the last owner of the organization', req.originalUrl, { code: 'ORG_LAST_OWNER', requestId })); return; }
      res.status(200).json(ApiResponse.success({ removed: true, principalId }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to remove organization member', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to remove organization member', req.originalUrl, requestId));
    }
  };

  // Change an existing member's role. Owner/admin-gated (same as addMember); refuses to demote the LAST
  // owner (409 — no orphaned org), mirroring removeMember.
  setMemberRole = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { principalId } = req.params;
      const { role } = (req.body ?? {}) as Record<string, unknown>;
      if (!UUID_RE.test(principalId)) { res.status(422).json(ApiResponse.validationProblem('`principalId` must be a uuid', req.originalUrl, [], requestId)); return; }
      if (typeof role !== 'string' || !ORG_ROLES.includes(role as OrgRole)) { res.status(422).json(ApiResponse.validationProblem(`\`role\` must be one of: ${ORG_ROLES.join(', ')}`, req.originalUrl, [], requestId)); return; }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner' && callerRole !== 'admin') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner or admin may change member roles', req.originalUrl, requestId)); return; }
      const outcome = await this.orgs.setMemberRole(req.params.orgId, principalId, role as OrgRole);
      if (outcome === 'not_found') { res.status(404).json(ApiResponse.notFoundProblem('member', principalId, req.originalUrl, requestId)); return; }
      if (outcome === 'last_owner') { res.status(409).json(ApiResponse.problemDetails('org-last-owner', 'Conflict', 409, 'cannot demote the last owner of the organization', req.originalUrl, { code: 'ORG_LAST_OWNER', requestId })); return; }
      res.status(200).json(ApiResponse.success({ updated: true, principalId, role }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to change member role', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to change member role', req.originalUrl, requestId));
    }
  };

  // Detach a workspace from the org (inverse of attach). Owner/admin-gated on the org; the SECDEF fn
  // additionally enforces workspace ownership + that it's in THIS org (false ⇒ 403).
  detachWorkspace = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const { workspaceId } = req.params;
      if (!UUID_RE.test(workspaceId)) { res.status(422).json(ApiResponse.validationProblem('`workspaceId` must be a uuid', req.originalUrl, [], requestId)); return; }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner' && callerRole !== 'admin') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner or admin may detach workspaces', req.originalUrl, requestId)); return; }
      const ok = await this.orgs.detachWorkspace(req.params.orgId, workspaceId, userId);
      if (!ok) { res.status(403).json(ApiResponse.forbiddenProblem('you can only detach a workspace you own that is in this organization', req.originalUrl, requestId)); return; }
      res.status(200).json(ApiResponse.success({ detached: true, workspaceId }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to detach workspace from organization', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to detach workspace', req.originalUrl, requestId));
    }
  };

  // Delete the org. OWNER-only (destructive): ungroups its workspaces + cascades members. The controller
  // pre-gates on owner; the SECDEF fn is the authority (false ⇒ not an owner).
  deleteOrg = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const callerRole = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!callerRole) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      if (callerRole !== 'owner') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner may delete the organization', req.originalUrl, requestId)); return; }
      const ok = await this.orgs.deleteOrg(req.params.orgId, userId);
      if (!ok) { res.status(403).json(ApiResponse.forbiddenProblem('only an owner may delete the organization', req.originalUrl, requestId)); return; }
      res.status(200).json(ApiResponse.success({ deleted: true, orgId: req.params.orgId }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to delete organization', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to delete organization', req.originalUrl, requestId));
    }
  };

  // Org-home cost roll-up (frame 02): per-workspace spend across the org + the total. Member-gated
  // (a non-member gets 404, existence not revealed); the cross-workspace read is done by the
  // membership-gated SECDEF fn behind the repo.
  getCost = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const role = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!role) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      const workspaces = await this.orgs.costRollup(req.params.orgId, userId);
      const total = workspaces.reduce(
        (acc, w) => ({ costUsdCents: acc.costUsdCents + w.costUsdCents, tokensIn: acc.tokensIn + w.tokensIn, tokensOut: acc.tokensOut + w.tokensOut }),
        { costUsdCents: 0, tokensIn: 0, tokensOut: 0 },
      );
      res.status(200).json(ApiResponse.success({ cost: { workspaces, total } }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read organization cost rollup', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read organization cost rollup', req.originalUrl, requestId));
    }
  };

  // Org-home fleet roll-up (frame 02): per-workspace agent counts across the org + the total. Member-gated.
  getFleet = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId)); return; }
      const role = await this.orgs.roleOfUser(req.params.orgId, userId);
      if (!role) { res.status(404).json(ApiResponse.notFoundProblem('organization', req.params.orgId, req.originalUrl, requestId)); return; }
      const workspaces = await this.orgs.fleetRollup(req.params.orgId, userId);
      const total = workspaces.reduce(
        (acc, w) => ({ agentCount: acc.agentCount + w.agentCount, activeCount: acc.activeCount + w.activeCount }),
        { agentCount: 0, activeCount: 0 },
      );
      res.status(200).json(ApiResponse.success({ fleet: { workspaces, total } }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read organization fleet rollup', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read organization fleet rollup', req.originalUrl, requestId));
    }
  };
}
