// Voice resources described for the shared resource-view kit — the schema is all a surface needs to get a
// Notion-style detail panel (and, later, a consistent rich table). A call is a read-only record; a number
// is editable (its label). Agent ids are resolved to names for display via getValue.
import type { ResourceSchema } from '@/shared/resource-view'
import type { Agent } from '@/shared/types/agent'
import type { CallRow, VoiceNumber } from '../api/voiceApi'

function agentNamer(agents: Agent[]) {
  return (id: string | null | undefined): string =>
    id ? agents.find((a) => a.id === id)?.name ?? `${id.slice(0, 8)}…` : ''
}

/** Call duration in seconds (started → ended, falling back to answered for live calls), or undefined when
 *  it hasn't started / has no end yet — formatted by the 'duration' field type as compact 'Hh Mm Ss'. */
function callDurationSeconds(c: CallRow): number | undefined {
  if (!c.started_at) return undefined
  const start = new Date(c.started_at).getTime()
  const endRaw = c.ended_at ?? c.answered_at
  if (!endRaw) return undefined
  const end = new Date(endRaw).getTime()
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return undefined
  return Math.round((end - start) / 1000)
}

/** A call — every field the dead-end table couldn't show (room, SIDs, the full timeline), read-only. */
export function callSchema(agents: Agent[]): ResourceSchema<CallRow> {
  const name = agentNamer(agents)
  return {
    getId: (c) => c.id,
    getTitle: (c) => `${c.direction === 'inbound' ? 'Inbound' : 'Outbound'} · ${c.to_number ?? c.from_number ?? c.id.slice(0, 8)}`,
    getValue: (c, f) => {
      if (f.key === 'assigned_agent_id') return name(c.assigned_agent_id)
      if (f.key === 'duration') return callDurationSeconds(c)
      return (c as unknown as Record<string, unknown>)[f.key]
    },
    fields: [
      { key: 'direction', type: 'single_select', label: 'Direction', options: ['inbound', 'outbound'] },
      { key: 'to_number', type: 'phone', label: 'To' },
      { key: 'from_number', type: 'phone', label: 'From' },
      { key: 'assigned_agent_id', type: 'text', label: 'Agent' },
      {
        key: 'status', type: 'single_select', label: 'Status',
        options: ['queued', 'ringing', 'active', 'completed', 'failed', 'no_answer'],
        tones: { completed: 'success', active: 'warning', ringing: 'warning', queued: 'warning', failed: 'destructive', no_answer: 'destructive' },
      },
      { key: 'duration', type: 'duration', label: 'Duration' },
      { key: 'started_at', type: 'datetime', label: 'Started' },
      { key: 'answered_at', type: 'datetime', label: 'Answered' },
      { key: 'ended_at', type: 'datetime', label: 'Ended' },
      { key: 'created_at', type: 'datetime', label: 'Created' },
      { key: 'provider', type: 'text', label: 'Provider' },
      { key: 'livekit_room', type: 'text', label: 'LiveKit room' },
      { key: 'external_call_sid', type: 'text', label: 'Provider call SID' },
    ],
    sections: [
      { title: 'Call', fields: ['direction', 'status', 'from_number', 'to_number', 'assigned_agent_id', 'duration'] },
      { title: 'Timeline', fields: ['started_at', 'answered_at', 'ended_at', 'created_at'] },
      { title: 'Provider', fields: ['provider', 'livekit_room', 'external_call_sid'], collapsed: true },
    ],
  }
}

/** A phone number — label is inline-editable (PATCH); the rest is read-only config the table never surfaced. */
export function numberSchema(agents: Agent[]): ResourceSchema<VoiceNumber> {
  const name = agentNamer(agents)
  return {
    getId: (n) => n.id,
    getTitle: (n) => n.label || n.e164,
    getValue: (n, f) => (f.key === 'default_agent_id' ? name(n.default_agent_id) : (n as unknown as Record<string, unknown>)[f.key]),
    fields: [
      { key: 'label', type: 'text', label: 'Label' },
      { key: 'e164', type: 'phone', label: 'Number' },
      { key: 'default_agent_id', type: 'text', label: 'Default agent' },
      { key: 'status', type: 'single_select', label: 'Status', options: ['active', 'suspended', 'released'], tones: { active: 'success', suspended: 'warning', released: 'outline' } },
      { key: 'provider', type: 'text', label: 'Provider' },
      { key: 'external_id', type: 'text', label: 'Provider id' },
      { key: 'outbound_trunk_id', type: 'text', label: 'Outbound trunk' },
      { key: 'capabilities', type: 'json', label: 'Capabilities' },
      { key: 'inbound_routing', type: 'json', label: 'Inbound routing' },
      { key: 'created_at', type: 'datetime', label: 'Created' },
    ],
    sections: [
      { title: 'Identity', fields: ['label', 'e164', 'default_agent_id', 'status'] },
      { title: 'Provider', fields: ['provider', 'external_id', 'outbound_trunk_id'], collapsed: true },
      { title: 'Routing', fields: ['capabilities', 'inbound_routing'], collapsed: true },
      { title: 'Metadata', fields: ['created_at'], collapsed: true },
    ],
  }
}

/** The one field on a number the PATCH endpoint accepts inline (label); everything else is read-only here. */
export const NUMBER_EDITABLE_KEYS = new Set(['label'])
