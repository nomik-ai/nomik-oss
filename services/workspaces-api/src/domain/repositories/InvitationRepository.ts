// 🟢 DOMAIN LAYER — invitation token repository contract (NEXT-3 Surface 4).
//
// Pure interface + the pending/lookup shapes. The Postgres implementation lives
// in infrastructure/repositories/PostgresInvitationRepository.ts, which also
// exports the runtime errors (InvitationNotFoundError / InvitationExpiredError /
// InvitationAlreadyAcceptedError) that markAccepted throws.

import type { MemberRole } from './MembershipRepository';

export interface PendingInvitation {
  readonly token: string;
  readonly workspaceId: string;
  readonly email: string;
  readonly role: MemberRole;
  readonly invitedByPrincipalId: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

/** Public-facing lookup shape — what `GET /v1/invites/:token` returns. */
export interface InvitationLookup {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly email: string;
  readonly role: MemberRole;
  readonly expiresAt: Date;
  readonly acceptedAt: Date | null;
}

export interface InvitationRepository {
  createPending(input: {
    token: string;
    workspaceId: string;
    email: string;
    role: MemberRole;
    invitedByPrincipalId: string;
    expiresAt: Date;
  }): Promise<PendingInvitation>;
  lookup(token: string): Promise<InvitationLookup | null>;
  markAccepted(token: string, acceptedByPrincipalId: string): Promise<PendingInvitation>;
  listPending(workspaceId: string): Promise<PendingInvitation[]>;
  getPending(workspaceId: string, token: string): Promise<PendingInvitation | null>;
  revoke(workspaceId: string, token: string): Promise<boolean>;
  revokeByEmail(workspaceId: string, email: string): Promise<number>;
}
