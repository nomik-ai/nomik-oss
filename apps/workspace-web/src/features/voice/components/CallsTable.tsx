// 🟦 PRESENTATION — Recent calls table.
//
// Reads GET /v1/calls. Rendered through the shared resource-view <ResourceTable> (the same virtualized,
// keyboard-navigable, sortable, resizable grid the records browser uses) so this surface is consistent with
// every other resource table. Columns: direction, to/from, agent, status, duration, started. The primary
// column carries the hover "Open" chip into the call detail peek; Enter / double-click on any row opens it too.
import { useMemo } from 'react'
import { Icon } from '@nomik/ui'
import { Phone } from 'lucide-react'
import { ResourceTable, type ResourceField } from '@/shared/resource-view'
import type { CallRow } from '../api/voiceApi'
import type { Agent } from '@/shared/types/agent'
import { callSchema } from '../lib/voiceSchemas'

interface CallsTableProps {
  calls: CallRow[]
  agents: Agent[]
  /** Row → open the call detail peek. */
  onOpen?: (id: string) => void
}

// The column order this table shows (a subset of the schema; the rest live in the detail peek).
const COLUMN_KEYS = ['direction', 'to_number', 'from_number', 'assigned_agent_id', 'status', 'duration', 'started_at']

export function CallsTable({ calls, agents, onOpen }: CallsTableProps) {
  const schema = useMemo(() => callSchema(agents), [agents])
  const columns = useMemo<ResourceField[]>(() => {
    const byKey = new Map(schema.fields.map((f) => [f.key, f]))
    return COLUMN_KEYS.map((k) => byKey.get(k)).filter((f): f is ResourceField => !!f)
  }, [schema])

  // A definite height is load-bearing for the virtualizer (this table sits in a natural-height Card, not a
  // flex column) — size to the rows, capped, with a comfortable floor for the empty state.
  const height = calls.length === 0 ? 220 : Math.min(560, 52 + calls.length * 40)

  return (
    <ResourceTable<CallRow>
      schema={schema}
      rows={calls}
      columns={columns}
      primaryKey="to_number"
      onOpen={onOpen}
      ariaLabel="Recent calls"
      height={height}
      columnWidthStorageKey="colw:voice-calls"
      emptyState={
        <div className="flex flex-col items-center gap-1 py-6 text-center">
          <Icon icon={Phone} size="xl" className="text-muted-foreground" />
          <p className="text-sm font-medium">No calls yet</p>
          <p className="text-sm text-muted-foreground">Inbound and outbound calls appear here as they happen.</p>
        </div>
      }
    />
  )
}
