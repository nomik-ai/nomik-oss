// next-UX P1 (spaces, frame 06) — pure projection for the cross-space members directory.
// Keeps the page JSX dumb: dedupe each member's roles, build a display label, sort self-first.

import type { DirectoryMember, WorkspaceRole } from '../types'

export interface DirectoryRow {
  principalId: string
  displayLabel: string
  email: string | null
  spaceNames: string[]
  roles: WorkspaceRole[] // distinct, ordered owner → admin → member
  hasPrivateSpace: boolean
  isSelf: boolean
}

const ROLE_ORDER: Record<WorkspaceRole, number> = { owner: 0, admin: 1, member: 2 }

/** The distinct roles a member holds across their shared spaces, ordered owner → admin → member. */
export function distinctRoles(member: DirectoryMember): WorkspaceRole[] {
  const seen = new Set<WorkspaceRole>()
  for (const s of member.sharedSpaces) seen.add(s.role)
  return [...seen].sort((a, b) => ROLE_ORDER[a] - ROLE_ORDER[b])
}

/** Project the API rows into sorted view rows: the viewer first, then alphabetical by label.
 *  Self is matched by EMAIL — the auth store exposes the user id, not the principal id (the row key),
 *  so email is the reliable self-signal (mirrors MembersPage). */
export function toDirectoryRows(members: DirectoryMember[], selfEmail: string | undefined): DirectoryRow[] {
  const self = selfEmail?.trim().toLowerCase() || undefined
  return members
    .map((m) => ({
      principalId: m.principalId,
      displayLabel: m.displayName?.trim() || m.email || m.principalId.slice(0, 8),
      email: m.email,
      spaceNames: m.sharedSpaces.map((s) => s.name),
      roles: distinctRoles(m),
      hasPrivateSpace: m.hasPrivateSpace,
      isSelf: !!self && !!m.email && m.email.toLowerCase() === self,
    }))
    .sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
      return a.displayLabel.localeCompare(b.displayLabel)
    })
}
