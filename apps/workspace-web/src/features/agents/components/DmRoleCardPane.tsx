// 🟦 PRESENTATION — DM right pane.
//
// First slice of P8c (three-pane /agents layout) per WS-UI-REFINEMENT.md.
// For DM channels (operator ↔ one agent), render a `<RoleCard>` from
// @nomik/ui/patterns to the right of the chat — surfacing the agent's
// identity, role, expertise, skills, status, last-active — so the operator
// has the agent's "what they can do" always visible while they chat.
//
// Groups stay two-pane until the channel-to-task data model lands (P8c full)
// — see project-atelier-brand-chosen memory + ATELIER-DESIGN-SYSTEM.md §6.

import { RoleCard } from '@nomik/ui/patterns'
import { StatusChip } from '@nomik/ui'
import { STATUS_KIND } from '@/shared/lib/status'
import { colorFor } from '@/shared/lib/identity'
import { getOperatorId } from '@/features/auth/operator'
import { timeAgo } from '@/shared/lib/time'
import type { FleetAgent } from '@/features/sessions/agentCatalog'
import type { AgentSummary, ChannelSummary } from '../types'

interface DmRoleCardPaneProps {
  channel: ChannelSummary
  agents: AgentSummary[]
  fleetById: Map<string, FleetAgent>
  labelOf: (id: string) => string
}

// Extract the DM peer (the non-operator member). DMs are 2-party so there's
// always exactly one peer; if it's somehow missing or it's the operator
// chatting with themselves, render nothing.
function dmPeerId(channel: ChannelSummary): string | null {
  if (channel.kind !== 'dm') return null
  const peer = channel.members.find((m) => m.kind === 'agent' && m.id !== getOperatorId())
  return peer?.id ?? null
}

// The persona is free-form per agents-api (worker reads it; UI only renders
// the well-known fields). Loose typing here matches the FleetAgent contract.
function readPersonaList(persona: unknown, key: string): string[] {
  if (!persona || typeof persona !== 'object') return []
  const v = (persona as Record<string, unknown>)[key]
  if (!Array.isArray(v)) return []
  return v.filter((s): s is string => typeof s === 'string')
}

function readPersonaString(persona: unknown, key: string): string | undefined {
  if (!persona || typeof persona !== 'object') return undefined
  const v = (persona as Record<string, unknown>)[key]
  return typeof v === 'string' && v.trim() ? v : undefined
}

export function DmRoleCardPane({ channel, agents, fleetById, labelOf }: DmRoleCardPaneProps) {
  const peerId = dmPeerId(channel)
  if (!peerId) return null

  const summary = agents.find((a) => a.id === peerId)
  const fleet = fleetById.get(peerId)
  const peerLabel = labelOf(peerId)
  const color = colorFor(peerId, peerLabel).bg

  const role = fleet?.role ?? readPersonaString(fleet?.persona, 'role') ?? 'agent'
  const expertise = readPersonaList(fleet?.persona, 'expertise')
  const skills = readPersonaList(fleet?.persona, 'skills') ?? []
  const tools = (Array.isArray(skills) && skills.length > 0 ? skills : expertise).slice(0, 8)
  const goals = readPersonaList(fleet?.persona, 'goals')
  const constraints = readPersonaList(fleet?.persona, 'constraints')
  const description = fleet?.description ?? readPersonaString(fleet?.persona, 'description')

  const status = summary?.status ?? 'offline'
  const lastSeen = summary?.lastActivityAt ?? summary?.lastSeenAt ?? summary?.lastHeartbeatAt
  // next-UX P1 (frame 14) — the shared nine-state vocabulary replaces this pane's ad-hoc
  // label/color maps; the wording stays the role-card's own (sentence case).
  const STATUS_WORD: Record<typeof status, string> = {
    working: 'Working',
    online: 'Online',
    standby: 'Resting',
    connecting: 'Connecting',
    offline: 'Offline',
  }

  return (
    <aside
      className="hidden lg:flex w-72 shrink-0 flex-col overflow-hidden border-l border-border-highlight-soft bg-sidebar"
      aria-label={`${peerLabel} role card`}
    >
      <div className="px-4 py-3 border-b border-border">
        <div className="text-label-xs font-bold uppercase tracking-wider text-muted-foreground">
          Agent · Role card
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        <RoleCard
          agent={{ id: peerId, name: peerLabel, role, color, initials: peerLabel.slice(0, 2).toUpperCase() }}
          scope={description ?? (expertise.length > 0 ? expertise.join(' · ') : undefined)}
          tools={tools.length > 0 ? tools : undefined}
          permissions={fleet?.model ? <>model <code className="font-mono">{fleet.model}</code></> : undefined}
          handoff={goals.length > 0 ? goals.slice(0, 3).join(' · ') : undefined}
          cost={constraints.length > 0 ? constraints.slice(0, 3).join(' · ') : undefined}
        />

        <div className="mt-5 grid grid-cols-[5rem_1fr] gap-2 text-xs">
          <span className="pt-0.5 text-label-xs font-bold uppercase tracking-wider text-muted-foreground/70">status</span>
          <span className="font-medium">
            <StatusChip status={STATUS_KIND[status]} label={STATUS_WORD[status]} className="text-xs" />
            {lastSeen && <span className="ml-1.5 text-muted-foreground font-normal">· {timeAgo(lastSeen)}</span>}
          </span>
        </div>
      </div>
    </aside>
  )
}
