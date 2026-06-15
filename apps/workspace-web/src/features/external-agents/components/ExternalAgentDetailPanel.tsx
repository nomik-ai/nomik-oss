// External agent detail — the first show surface for a BYO agent binding, on the shared resource-view kit.
// Read-only (a binding is immutable post-bind; the only mutation is Revoke, offered as a footer action): a
// Binding section + Timeline + a "Reach" tab listing every granted tool (the card only showed a summary).
import { useMemo } from 'react'
import { Badge, Button, Icon } from '@nomik/ui'
import { Trash2 } from 'lucide-react'
import { ResourceDetailSheet, type DetailParam, type ResourceSchema } from '@/shared/resource-view'
import type { ExternalAgent } from '../api/types'

function externalAgentSchema(): ResourceSchema<ExternalAgent> {
  return {
    getId: (a) => a.id,
    getTitle: (a) => a.label,
    getValue: (a, f) => (a as unknown as Record<string, unknown>)[f.key],
    fields: [
      { key: 'label', type: 'text', label: 'Label' },
      { key: 'endpointUrl', type: 'url', label: 'Endpoint' },
      { key: 'status', type: 'single_select', label: 'Status', options: ['pending', 'active', 'revoked'], tones: { pending: 'secondary', active: 'success', revoked: 'outline' } },
      { key: 'createdAt', type: 'datetime', label: 'Connected' },
      { key: 'updatedAt', type: 'datetime', label: 'Updated' },
      { key: 'revokedAt', type: 'datetime', label: 'Revoked' },
    ],
    sections: [
      { title: 'Binding', fields: ['label', 'endpointUrl', 'status'] },
      { title: 'Timeline', fields: ['createdAt', 'updatedAt', 'revokedAt'], collapsed: true },
    ],
  }
}

export function ExternalAgentDetailPanel({ agents, param, onRevoke, revoking, loading }: {
  agents: ExternalAgent[]; param: DetailParam; onRevoke?: (id: string) => void; revoking?: boolean; loading?: boolean
}) {
  const schema = useMemo(() => externalAgentSchema(), [])
  if (!param.openId) return null
  const item = agents.find((a) => a.id === param.openId)
  return (
    <ResourceDetailSheet
      schema={schema}
      item={item}
      loading={loading}
      error={!loading && !item}
      onClose={param.close}
      fullscreen={param.fullscreen}
      onToggleFullscreen={param.toggleFullscreen}
      resizeStorageKey="external-agent"
      tabs={[{ key: 'reach', label: 'Reach', render: (a) => <ReachList tools={a.grantedTools} /> }]}
      footer={item && item.status !== 'revoked' && onRevoke
        ? <Button size="sm" variant="outline" disabled={revoking} onClick={() => onRevoke(item.id)}><Icon icon={Trash2} size="xs" className="mr-1" /> Revoke</Button>
        : undefined}
    />
  )
}

function ReachList({ tools }: { tools: string[] }) {
  if (!tools.length) return <p className="py-4 text-center text-sm text-muted-foreground">No tools granted.</p>
  return <div className="flex flex-wrap gap-1.5">{tools.map((t) => <Badge key={t} variant="outline">{t}</Badge>)}</div>
}
