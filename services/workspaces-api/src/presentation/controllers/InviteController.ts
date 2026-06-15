// 🔴 PRESENTATION LAYER - NEXT-3 Surface 4: invite-by-email-token accept flow.
//
// Two public-ish routes pair with the email-token flow added in migration 100:
//
//   GET  /v1/invites/:token          — UNAUTHENTICATED. Returns workspace name,
//                                       role, invitee email, expires_at so the
//                                       AcceptInvitePage can render the offer.
//                                       Resolves via SECURITY DEFINER lookup
//                                       (no RLS context required).
//
//   POST /v1/invites/:token/accept   — AUTHENTICATED (Bearer). Validates the
//                                       caller's email matches the invite,
//                                       marks the token accepted, and joins
//                                       the caller into workspace_members.
//                                       Returns { workspaceId, role } so the
//                                       FE can redirect to /workspaces/:id.
//
// The frontend AcceptInvitePage handles the signup-or-login dance: if the
// invitee doesn't have an account, the FE calls accounts-api /v1/auth/register
// first, stores the tokens, then calls /accept. This keeps user-creation in
// accounts-api (single owner of auth.users) — workspaces-api just owns the
// workspace-join + token validation.

import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { Database, ApiResponse, IDENTITY_ERROR_CODES, getPrincipalDisplay, createS2sFetch, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';

// Outbound s2s to accounts-api (single owner of auth.users) for invite-driven
// email verification. Module-level — one signer for the process.
const s2sFetch = createS2sFetch({ callerService: 'workspaces-api' });
import {
  InvitationNotFoundError,
  InvitationAlreadyAcceptedError,
  InvitationExpiredError,
} from '@infrastructure/repositories/PostgresInvitationRepository';
import type { InvitationRepository } from '../../domain/repositories/InvitationRepository';
import type { MembershipRepository } from '../../domain/repositories/MembershipRepository';
import type { AuditLogService } from '../../modules/audit';
import { AUDIT_PRIMITIVES } from '../../modules/audit';
import appConfig from '@config/environment';

export class InviteController {
  constructor(
    private readonly db: Database,
    private readonly invitations: InvitationRepository,
    private readonly members: MembershipRepository,
    private readonly logger: Logger,
    private readonly audit: AuditLogService,
    private readonly generalChannel: import('@infrastructure/nats/WorkspaceGeneralChannel').WorkspaceGeneralChannel,
    /** Optional — gaps/12 A0: wakes the Oracle to orient a freshly-joined member.
     *  Absent (dev without NATS) the join proceeds silently — fail-soft by design. */
    private readonly arrivalNotifier?: import('@application/services/MemberArrivalNotifier').MemberArrivalNotifier
  ) {}

  /** GET /v1/invites/:token — public lookup so the accept page can render. */
  async lookup(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const token = String(req.params.token || '');
      if (!token || token.length < 16) {
        res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Invalid invite token', req.path, { errors: [
          { field: 'token', message: 'token required', code: 'INVALID_VALUE', value: '' },
        ], requestId }));
        return;
      }
      const info = await this.invitations.lookup(token);
      if (!info) {
        res.status(404).json(ApiResponse.notFoundProblem('Invitation', token.slice(0, 8) + '…', req.path, requestId));
        return;
      }
      // Deliberately surface the accepted/expired state so the FE renders the
      // right "this invite is no longer valid" copy instead of treating it as
      // a not-found (the token DID exist; the human deserves to know why).
      const now = new Date();
      const expired = info.expiresAt < now;
      const accepted = info.acceptedAt !== null;
      res.status(200).json(ApiResponse.success({
        workspaceId: info.workspaceId,
        workspaceName: info.workspaceName,
        email: info.email,
        role: info.role,
        expiresAt: info.expiresAt.toISOString(),
        acceptedAt: accepted ? info.acceptedAt!.toISOString() : null,
        expired,
        accepted,
      }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to lookup invitation', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to look up invitation', req.path, requestId));
    }
  }

  /** Best-effort: ask accounts-api (owner of auth.users) to mark the invitee's
   *  email verified now that they've accepted an invite sent to that address.
   *  Never throws — failure is logged and the join still succeeds. */
  private async markEmailVerified(email: string, requestId: string): Promise<void> {
    try {
      const base = appConfig.peers.accountsApiUrl.replace(/\/+$/, '');
      const res = await s2sFetch(`${base}/v1/internal/_s2s/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        this.logger.warn('invite accept: email-verify s2s non-2xx', { status: res.status, requestId });
      }
    } catch (err: any) {
      this.logger.warn('invite accept: email-verify s2s failed', { error: err?.message, requestId });
    }
  }

  /** POST /v1/invites/:token/accept — authenticated. Caller's JWT email must
   *  match the invite's email; otherwise 403 (prevents an authenticated user
   *  from claiming a token addressed to someone else).
   *
   *  Identity: principalContext(db) on the route mount sets req.principal +
   *  ensures the human's identity.principals row exists. Controller reads
   *  via getPrincipalDisplay — no req.user/req.tokenData direct access.
   *  See IDENTITY-UNIFICATION.md §1.1. */
  async accept(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    const areq = req as AuthzRequest;
    try {
      if (!areq.principal) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const caller = getPrincipalDisplay(areq);
      const callerEmail = caller.email;
      if (!callerEmail) {
        // Invite acceptance is human-only (an agent's JWT carries no email).
        res.status(403).json(ApiResponse.forbiddenProblem(
          'Invitation acceptance requires a human caller', req.path, requestId, IDENTITY_ERROR_CODES.AGENT_FORBIDDEN));
        return;
      }
      const token = String(req.params.token || '');
      if (!token || token.length < 16) {
        res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Invalid invite token', req.path, { errors: [
          { field: 'token', message: 'token required', code: 'INVALID_VALUE', value: '' },
        ], requestId }));
        return;
      }

      // Resolve the invite via SECURITY DEFINER lookup so we know which
      // workspace to bind before the mark-accepted UPDATE runs under RLS.
      const info = await this.invitations.lookup(token);
      if (!info) {
        res.status(404).json(ApiResponse.notFoundProblem('Invitation', token.slice(0, 8) + '…', req.path, requestId));
        return;
      }
      if (info.acceptedAt !== null) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(409).json(ApiResponse.problemDetails('invite-already-accepted', 'Invitation Already Accepted',
          409, 'This invitation has already been accepted.', req.path, { requestId }));
        return;
      }
      if (info.expiresAt < new Date()) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(410).json(ApiResponse.problemDetails('invite-expired', 'Invitation Expired',
          410, 'This invitation has expired. Ask the workspace admin to re-invite you.', req.path, { requestId }));
        return;
      }
      if (info.email.toLowerCase() !== callerEmail.toLowerCase()) {
        // Don't disclose the invitee email — could enable enumeration. Just say
        // "this invite isn't for you." Audit the mismatch with the workspace
        // scope so admins can see it.
        await this.audit.emit({
          workspaceId: info.workspaceId,
          principalId: null,
          primitive: AUDIT_PRIMITIVES.MEMBER_ADD,
          ctx: { via: 'invite', reason: 'email-mismatch', tokenPrefix: token.slice(0, 8) },
          outcome: 'denied',
        });
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.problemDetails('invite-email-mismatch', 'Forbidden',
          403, 'This invitation was issued for a different email address.', req.path, { requestId }));
        return;
      }

      // Caller's principal id — principalContext (route mount) already ran
      // ensureHumanPrincipal, so req.principal.id is the identity.principals.id
      // we need without a second DB round-trip.
      const principalId = areq.principal.id;

      // Bind workspace + principal GUCs so the mark-accepted UPDATE + the
      // membership INSERT both pass FORCEd RLS. addHumanMember does its own
      // identity.principals lookup by email — we already have the principal,
      // but we use the existing repo method for the membership upsert + audit
      // hook + context_prefs seeding (D45) it provides for free.
      await this.db.runInWorkspace({ workspaceId: info.workspaceId, principalId }, async () => {
        try {
          await this.invitations.markAccepted(token, principalId);
        } catch (err) {
          // Race: another tab raced our accept. Surface but don't fail the
          // whole flow — the membership upsert below is idempotent.
          if (err instanceof InvitationAlreadyAcceptedError) {
            this.logger.info('Invitation race: already accepted in another request', { tokenPrefix: token.slice(0, 8), requestId });
          } else if (err instanceof InvitationExpiredError) {
            throw err;  // re-throw — the outer handler turns it into 410
          } else if (err instanceof InvitationNotFoundError) {
            throw err;  // 404
          } else {
            throw err;
          }
        }
        await this.members.addHumanMember(info.workspaceId, callerEmail, info.role);
      });

      // Slack-faithful #general — the invitee auto-joins the workspace-wide
      // channel. Best-effort (chat-meta failure logged not raised); the
      // workspace_members PG row is already authoritative.
      void this.generalChannel.addToGeneral(info.workspaceId, principalId, 'human');

      // next-UX gaps/12 A0 — deterministic arrival detection: wake the Oracle to orient the
      // joiner. Best-effort like addToGeneral above; the join NEVER fails on a greeting.
      void this.arrivalNotifier?.notifyArrived({
        workspaceId: info.workspaceId,
        memberId: principalId,
        displayName: callerEmail.split('@')[0],
        role: info.role,
        via: 'invite',
      });

      // Auto-verify the invitee's email: clicking the link we emailed to that
      // address + authenticating as it is proof of control. accounts-api owns
      // auth.users, so we ask it over s2s rather than writing across the
      // boundary. Best-effort — a verify blip must not fail the join.
      void this.markEmailVerified(callerEmail, requestId);

      await this.audit.emit({
        workspaceId: info.workspaceId,
        principalId,
        primitive: AUDIT_PRIMITIVES.MEMBER_ADD,
        ctx: { via: 'invite', email: callerEmail, role: info.role, tokenPrefix: token.slice(0, 8) },
      });
      this.logger.info('Invitation accepted', { workspaceId: info.workspaceId, principalId, role: info.role });
      res.status(200).json(ApiResponse.success({
        workspaceId: info.workspaceId,
        workspaceName: info.workspaceName,
        role: info.role,
      }, requestId));
    } catch (error: any) {
      if (error instanceof InvitationExpiredError) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(410).json(ApiResponse.problemDetails('invite-expired', 'Invitation Expired',
          410, 'This invitation has expired. Ask the workspace admin to re-invite you.', req.path, { requestId }));
        return;
      }
      if (error instanceof InvitationNotFoundError) {
        res.status(404).json(ApiResponse.notFoundProblem('Invitation', '…', req.path, requestId));
        return;
      }
      this.logger.error('Failed to accept invitation', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to accept invitation', req.path, requestId));
    }
  }
}
