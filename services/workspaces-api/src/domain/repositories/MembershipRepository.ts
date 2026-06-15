// 🟢 DOMAIN LAYER — workspace membership repository contract
// (D7 multi-owner, D4 human-only floor, D45 per-workspace context prefs).
//
// Pure interface + row/role shapes. The Postgres implementation lives in
// infrastructure/repositories/PostgresMembershipRepository.ts, which also
// exports the runtime LastOwnerRemovalError thrown by changeRole/removeMember.

import type { ContextPrefs } from '@nomik/platform';

export type MemberRole = 'owner' | 'admin' | 'member';

export interface MemberRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly userId: string | null;
  readonly type: 'human' | 'agent';
  readonly email: string | null;
  readonly displayName: string | null;
  readonly role: MemberRole;
  readonly createdAt: Date;
}

// next-UX P1 (spaces, frame 06) — one row of the cross-space members directory. `sharedSpaces`
// is the NON-personal workspaces the caller and this member both belong to (with the member's role
// in each). `hasPrivateSpace` is a BOOLEAN — a private home is "a lock, not a link": its id is never
// exposed (the SECURITY DEFINER workspace.member_directory fn enforces that).
export interface DirectoryMemberRow {
  readonly principalId: string;
  readonly type: 'human' | 'agent';
  readonly displayName: string | null;
  readonly email: string | null;
  readonly sharedSpaces: ReadonlyArray<{ workspaceId: string; name: string; role: MemberRole }>;
  readonly hasPrivateSpace: boolean;
}

export interface MembershipRepository {
  listMembers(workspaceId: string): Promise<MemberRow[]>;
  /** The caller's cross-space people directory: every human they share a team/org space with. */
  listDirectory(callerPrincipalId: string): Promise<DirectoryMemberRow[]>;
  addHumanMember(
    workspaceId: string,
    email: string,
    role: MemberRole
  ): Promise<{ memberId: string; principalId: string; userId: string; created: boolean }>;
  getContextPrefs(workspaceId: string, principalId: string): Promise<ContextPrefs | null>;
  updateContextPrefs(workspaceId: string, principalId: string, prefs: ContextPrefs): Promise<ContextPrefs | null>;
  /** gaps/12 A1 — `undefined` = no membership row; `null` = member exists, not yet oriented. */
  getOnboardedAt(workspaceId: string, principalId: string): Promise<Date | null | undefined>;
  /** gaps/12 A1 — idempotent COALESCE stamp; returns the (first) orientation moment, null if no row. */
  markOnboarded(workspaceId: string, principalId: string): Promise<Date | null>;
  changeRole(
    workspaceId: string,
    principalId: string,
    newRole: MemberRole
  ): Promise<{ member: MemberRow; previousRole: MemberRole } | null>;
  removeMember(workspaceId: string, principalId: string): Promise<boolean>;
  exportMyMembership(
    workspaceId: string,
    principalId: string
  ): Promise<{ workspaceId: string; member: MemberRow; exportedAt: string } | null>;
}
