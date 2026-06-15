// Connector binding detail — the first show surface for an active connection, on the shared resource-view
// kit. Read-only: the full connection picture (scope · tier · model · last-used/connected), where the
// Connected row only had room for kind + auth + a validated timestamp. Revoke/re-auth stay on the row + the
// catalog (governed flows), not here.
import { useMemo } from 'react'
import { ResourceDetailSheet, type DetailParam } from '@/shared/resource-view'
import type { ConnectorBinding } from '../api/connectionsApi'
import { connectorBindingSchema } from '../lib/connectorBindingSchema'

export function ConnectionDetailPanel({ bindings, param, loading }: { bindings: ConnectorBinding[]; param: DetailParam; loading?: boolean }) {
  const schema = useMemo(() => connectorBindingSchema(), [])
  if (!param.openId) return null
  const item = bindings.find((b) => b.id === param.openId)
  return (
    <ResourceDetailSheet
      schema={schema}
      item={item}
      loading={loading}
      error={!loading && !item}
      onClose={param.close}
      fullscreen={param.fullscreen}
      onToggleFullscreen={param.toggleFullscreen}
      resizeStorageKey="connector-binding"
    />
  )
}
