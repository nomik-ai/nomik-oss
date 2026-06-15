// Workspace membership (D7 multi-owner, D10 members = global users + role).
// Distinct from team membership — this is the workspace tenancy boundary itself,
// owned by WS-ISO. `workspace_members` only holds humans.

export type WorkspaceRole = 'owner' | 'admin' | 'member'

export interface WorkspaceMember {
  principalId: string          // identity.principals.id — the mutation key
  email: string
  displayName: string | null
  role: WorkspaceRole
  createdAt: string            // ISO timestamp (serialized server Date)
}

// next-UX P1 (spaces, frame 06) — one row of the CROSS-space directory (GET /v1/members). Distinct
// from WorkspaceMember (single-workspace roster): a directory member spans every team/org space you
// share. `hasPrivateSpace` is a BOOLEAN — the private home is "a lock, not a link"; its id is never
// sent (the SECURITY DEFINER member_directory fn enforces that server-side).
export interface DirectorySharedSpace {
  workspaceId: string
  name: string
  role: WorkspaceRole
}

export interface DirectoryMember {
  principalId: string
  type: 'human' | 'agent'
  displayName: string | null
  email: string | null
  sharedSpaces: DirectorySharedSpace[]
  hasPrivateSpace: boolean
}
