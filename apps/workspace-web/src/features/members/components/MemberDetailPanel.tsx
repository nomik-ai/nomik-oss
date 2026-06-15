// Member directory detail — the first show surface for a person in the cross-space directory, built on the
// shared resource-view kit. Read-only (the directory is a SECURITY DEFINER projection — no per-member writes
// from here): a Profile section + a "Team spaces" tab listing the shared spaces & roles. The private space
// stays a lock, never a link (its id is never sent), so there's nothing to open into.
import { useMemo } from 'react'
import { Badge } from '@nomik/ui'
import { ResourceDetailSheet, type DetailParam, type ResourceSchema } from '@/shared/resource-view'
import type { DirectoryMember } from '../types'

function directorySchema(): ResourceSchema<DirectoryMember> {
  return {
    getId: (m) => m.principalId,
    getTitle: (m) => m.displayName || m.email || `${m.principalId.slice(0, 8)}…`,
    getValue: (m, f) => (m as unknown as Record<string, unknown>)[f.key],
    fields: [
      { key: 'displayName', type: 'text', label: 'Name' },
      { key: 'email', type: 'email', label: 'Email' },
      { key: 'type', type: 'single_select', label: 'Type', options: ['human', 'agent'] },
      { key: 'hasPrivateSpace', type: 'checkbox', label: 'Has private space' },
    ],
    sections: [{ title: 'Profile', fields: ['displayName', 'email', 'type', 'hasPrivateSpace'] }],
  }
}

export function MemberDetailPanel({ members, param, loading }: { members: DirectoryMember[]; param: DetailParam; loading?: boolean }) {
  const schema = useMemo(() => directorySchema(), [])
  if (!param.openId) return null
  const item = members.find((m) => m.principalId === param.openId)
  return (
    <ResourceDetailSheet
      schema={schema}
      item={item}
      loading={loading}
      error={!loading && !item}
      onClose={param.close}
      fullscreen={param.fullscreen}
      onToggleFullscreen={param.toggleFullscreen}
      resizeStorageKey="member"
      tabs={[{ key: 'spaces', label: 'Team spaces', render: (m) => <SpacesList m={m} /> }]}
    />
  )
}

function SpacesList({ m }: { m: DirectoryMember }) {
  if (m.sharedSpaces.length === 0) return <p className="py-4 text-center text-sm text-muted-foreground">No shared spaces.</p>
  return (
    <ul className="space-y-1.5">
      {m.sharedSpaces.map((s) => (
        <li key={s.workspaceId} className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
          <span className="min-w-0 truncate text-sm">{s.name}</span>
          <Badge variant="secondary" className="capitalize">{s.role}</Badge>
        </li>
      ))}
    </ul>
  )
}
