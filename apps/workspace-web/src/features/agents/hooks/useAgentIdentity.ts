import { useCallback, useMemo, useRef } from 'react'
import { useFleetRoster } from '@/features/sessions/agentCatalog'
import { agentLabel, type AgentLiveStatus, type AgentSummary } from '../types'

export interface AgentIdentity {
  agentById: Map<string, AgentSummary>
  nameFor: (id: string) => string | undefined
  labelOf: (id: string, fallbackAlias?: string) => string
  statusOf: (id: string) => AgentLiveStatus
}

// The single identity source for the agents feature: live alias → roster persona
// name (Atlas/Devin/Piper/Quinn) → short id. The roster is fetched from agents-api
// per WS7 (no more static JSON); persona.name is read from the workspace's row.
//
// R17 — `nameFor` / `labelOf` / `statusOf` MUST be reference-stable across renders.
// Without this, the 20s agents-list refetch (R9 SAFETY_NET_REFETCH_MS) re-creates
// `agentById` (new Map ref) → re-creates nameFor (new callback) → re-creates
// labelOf (new callback) → invalidates `mentionTargets` useMemo on every visible
// MessageRow AND triggers MessageRow's default memo to re-render every visible
// row. That's a periodic 20s full-list re-render hitch on top of the streaming.
//
// Trade: an agent rename won't propagate to ALREADY-rendered messages' mention
// labels until the message itself updates (new mention array). Rename is rare;
// stale name in old messages is cosmetic. The committed name on the message
// content + its underlying id stay correct (click-to-navigate still works).
export function useAgentIdentity(agents: AgentSummary[]): AgentIdentity {
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents])
  const roster = useFleetRoster()
  // Stash the latest lookup tables in a ref. Callbacks below read from the ref
  // so their identity never changes; renders that happen AFTER the ref updates
  // see fresh data.
  const lookupRef = useRef({ agentById, rosterById: roster.byId })
  lookupRef.current = { agentById, rosterById: roster.byId }

  const nameFor = useCallback((id: string): string | undefined => {
    const { agentById: live, rosterById } = lookupRef.current
    const liveAlias = live.get(id)?.alias
    // runtime-api ships `id.slice(0,8)` AS the live alias while its NATS roster
    // hasn't hydrated the persona yet (the "Connecting" window) — that's a
    // not-resolved sentinel, not a name. Treating it as authoritative is what
    // made an agent render as its id-8 until it came fully online. So skip an
    // alias that's just the id-8 and fall through to the durable agents-api
    // roster below; a real operator rename (anything else) still wins here.
    const idSlice = id.length > 12 ? id.slice(0, 8) : id
    if (liveAlias && liveAlias.trim() && liveAlias !== idSlice) return liveAlias
    const row = rosterById.get(id)
    const persona = row?.persona as { name?: unknown } | undefined
    if (typeof persona?.name === 'string' && persona.name.trim()) return persona.name
    // Persona may carry no `name` key — fall back to the row's canonical
    // top-level name before agentLabel's final id-8. Returning undefined (not
    // the id-8) preserves the fallbackAlias path for non-roster human peers.
    if (typeof row?.name === 'string' && row.name.trim()) return row.name
    return undefined
  }, [])
  // fallbackAlias = the message's server-stamped `fromAlias`, used when the id has no roster entry
  // (other human operators) so they render by name instead of a raw id-slice.
  const labelOf = useCallback(
    (id: string, fallbackAlias?: string) => agentLabel(id, nameFor(id), fallbackAlias),
    [nameFor],
  )
  const statusOf = useCallback(
    (id: string): AgentLiveStatus => lookupRef.current.agentById.get(id)?.status ?? 'offline',
    [],
  )
  return { agentById, nameFor, labelOf, statusOf }
}
