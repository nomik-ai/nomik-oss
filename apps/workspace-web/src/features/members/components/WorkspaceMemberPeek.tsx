// Workspace member detail peek — the People surface on the shared resource-view kit. The role is
// inline-editable, but ONLY through the SAME gating the roster card uses (can('member.set_role') · canActOn ·
// not-the-last-owner) and the SAME `useSetMemberRole` mutation — no second permission model, no second write
// path. Other fields (name/email/joined) are read-only. Opened from the roster; closeable; expandable.
import { useMemo } from 'react'
import { ResourceDetailSheet, type DetailParam, type ResourceSchema } from '@/shared/resource-view'
import { useSetMemberRole } from '../hooks/useMembers'
import { assignableRolesFor, can, canActOn, isLastOwner } from '../can'
import type { WorkspaceMember, WorkspaceRole } from '../types'

type Row = WorkspaceMember & { isSelf: boolean }

function memberSchema(grantable: WorkspaceRole[]): ResourceSchema<Row> {
  const options = grantable.length ? grantable : (['owner', 'admin', 'member'] as WorkspaceRole[])
  return {
    getId: (m) => m.principalId,
    getTitle: (m) => m.displayName || m.email,
    getValue: (m, f) => (m as unknown as Record<string, unknown>)[f.key],
    fields: [
      { key: 'displayName', type: 'text', label: 'Name' },
      { key: 'email', type: 'email', label: 'Email' },
      { key: 'role', type: 'single_select', label: 'Role', options, tones: { owner: 'default', admin: 'secondary', member: 'outline' } },
      { key: 'createdAt', type: 'datetime', label: 'Joined' },
    ],
    sections: [{ title: 'Member', fields: ['displayName', 'email', 'role', 'createdAt'] }],
  }
}

export function WorkspaceMemberPeek({ workspaceId, rows, myRole, param, loading }: {
  workspaceId: string; rows: Row[]; myRole: WorkspaceRole; param: DetailParam; loading?: boolean
}) {
  const setMemberRole = useSetMemberRole(workspaceId)
  const grantable = assignableRolesFor(myRole)
  const schema = useMemo(() => memberSchema(grantable), [grantable])
  if (!param.openId) return null
  const item = rows.find((m) => m.principalId === param.openId)

  // SAME reach test as the card: you can act on this member, and they aren't the workspace's last owner.
  const roleEditable = !!item && can(myRole, 'member.set_role') && canActOn(myRole, item) && !isLastOwner(rows, item)
  const onEditField = (id: string, key: string, value: unknown) => {
    if (key !== 'role') return
    setMemberRole.mutate({ principalId: id, role: value as WorkspaceRole })
  }

  return (
    <ResourceDetailSheet
      schema={schema}
      item={item}
      loading={loading}
      error={!loading && !item}
      onClose={param.close}
      onEditField={onEditField}
      canEdit={(f) => f.key === 'role' && roleEditable}
      fullscreen={param.fullscreen}
      onToggleFullscreen={param.toggleFullscreen}
      resizeStorageKey="ws-member"
    />
  )
}
