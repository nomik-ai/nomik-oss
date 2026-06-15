// 🔵 APPLICATION — shared member add-or-invite carry-out (AGENT-CAPABILITY-GAP-AUDIT Phase 9, bucket B).
//
// The agent-propose executor (ActionApprovalService, member.manage op:invite) uses this to COMMIT an
// approved invite. It mirrors MembershipController.addMember's add-existing-user-OR-email-token-invite
// branch using the SAME primitives (members.addHumanMember / invitations.createPending / sendTemplated
// with the identical templates + links), so behaviour matches the human path exactly.
//
// Why a parallel copy (not a refactor of addMember): the clean single-source path is to inject the
// approval flow into MembershipController, which needs Container.ts (held by a concurrent session), and
// addMember has no test to de-risk a refactor. This is a deliberate, documented parallel impl to unify
// with addMember once Container.ts is free. Best-effort #general add + audit are intentionally omitted
// (the membership row is the source of truth; #general re-seeds from workspace_members on next list).
//
// Caller MUST run inside db.runInWorkspace({ workspaceId }) — the member/invite writes are RLS-scoped.
import { sendTemplated } from '@nomik/platform';
import { randomBytes } from 'crypto';
import appConfig from '@config/environment';
import type { Logger } from 'winston';
import type { MembershipRepository, MemberRole } from '../domain/repositories/MembershipRepository';
import type { InvitationRepository } from '../domain/repositories/InvitationRepository';

const INVITE_TTL_DAYS = 7;
const newInviteToken = (): string => randomBytes(32).toString('base64url');
const acceptInviteLink = (token: string): string => `${appConfig.appUrl}/invites/${encodeURIComponent(token)}`;
const inviteLink = (workspaceId: string): string => `${appConfig.appUrl}/workspaces/${encodeURIComponent(workspaceId)}`;

export interface MemberInviteOutcome {
  pending: boolean;
  principalId?: string;
  expiresAt?: string;
}

export async function applyMemberInvite(
  members: MembershipRepository,
  invitations: InvitationRepository,
  logger: Logger,
  workspaceId: string,
  email: string,
  role: MemberRole,
  inviterPrincipalId: string,
): Promise<MemberInviteOutcome> {
  try {
    const result = await members.addHumanMember(workspaceId, email, role);
    if (result.created) {
      try {
        await sendTemplated({ to: email, template: 'workspace-invite-existing', props: { role, workspaceUrl: inviteLink(workspaceId) }, replyTo: appConfig.email.replyTo });
      } catch (e: any) { logger.warn?.('member invite email failed', { email, error: e?.message }); }
    }
    return { pending: false, principalId: result.principalId };
  } catch (err: any) {
    // New-user path: pivot to the email-token invite (mirrors addMember's catch on "No active user").
    if (typeof err?.message !== 'string' || !err.message.startsWith('No active user with email')) throw err;
    const token = newInviteToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
    const invite = await invitations.createPending({ token, workspaceId, email, role, invitedByPrincipalId: inviterPrincipalId, expiresAt });
    try {
      await sendTemplated({ to: email, template: 'workspace-invite-token', props: { role, acceptUrl: acceptInviteLink(token), ttlDays: INVITE_TTL_DAYS }, replyTo: appConfig.email.replyTo, idempotencyKey: `invite-token:${token}` });
    } catch (e: any) { logger.warn?.('member invite-token email failed', { email, error: e?.message }); }
    return { pending: true, expiresAt: invite.expiresAt.toISOString() };
  }
}
