import type { WorkspaceMember, WorkspaceRole } from './types'

// UI mirror of can(principal, primitive, ctx) (D8 parity contract): the same
// primitives the backend gates on, so controls hide what a role can't do.
export type MemberPrimitive =
  | 'member.invite'
  | 'member.set_role'
  | 'member.remove'
  | 'workspace.delete'

const ROLE_PRIMITIVES: Record<WorkspaceRole, MemberPrimitive[]> = {
  owner: ['member.invite', 'member.set_role', 'member.remove', 'workspace.delete'],
  admin: ['member.invite', 'member.set_role', 'member.remove'],
  member: [],
}

export const can = (role: WorkspaceRole, primitive: MemberPrimitive): boolean =>
  ROLE_PRIMITIVES[role].includes(primitive)

// Human-only floor (D4): a workspace must always keep at least one owner.
export const isLastOwner = (members: WorkspaceMember[], target: WorkspaceMember): boolean =>
  target.role === 'owner' && members.filter((m) => m.role === 'owner').length <= 1

// An admin can manage peers but not owners; only an owner can touch owners.
export const canActOn = (actor: WorkspaceRole, target: WorkspaceMember): boolean => {
  if (actor === 'owner') return true
  if (actor === 'admin') return target.role !== 'owner'
  return false
}

// Roles an actor may grant (D7 multi-owner: only owners can add another owner).
export const assignableRolesFor = (actor: WorkspaceRole): WorkspaceRole[] => {
  if (actor === 'owner') return ['owner', 'admin', 'member']
  if (actor === 'admin') return ['admin', 'member']
  return []
}
