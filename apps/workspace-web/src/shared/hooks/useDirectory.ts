import { useMemo } from 'react'
import { useGoals } from '@/features/goals/hooks/useGoals'
import { useChannels, useAgents } from '@/features/agents/hooks/useAgentMessaging'
import { useWorkspaceMembers } from '@/features/agents/hooks/useWorkspaceMembers'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { getOperatorId } from '@/features/auth/operator'

// next-UX UI-sanitization R1 — the ONE place an id becomes a display name. Generalises the three
// copy-pasted `goalTitle` Maps (Board/Cost/Fleet) + the `channelLabel` heuristic + the scattered
// `${id.slice(0,8)}…` fallbacks into a single resolver, so a raw UUID never leaks to the UI.
//
// Invariant: a resolver NEVER returns a UUID. An unknown id → a typed placeholder ("Untitled goal",
// "Member"), surfaced rather than leaked. That contract is what the `no-raw-id-labels` gate protects.
export interface Directory {
  /** Goal title, or "Untitled goal" — never the raw id. */
  goalTitle: (id: string) => string
  /** Channel title WITHOUT the `#` (caller owns the prefix); `global` → "General". */
  channelName: (id: string) => string
  /** Agent alias, or "Agent". */
  agentLabel: (id: string) => string
  /** Human display name; operator → "You", `voice:<e164>` → the bare number. */
  memberName: (principalId: string) => string
  /** Resolve a principal to a label + kind — the input for `<CrewStack>` / avatars. */
  nameFor: (principalId: string) => { label: string; kind: 'human' | 'agent' }
}

// Pure core — testable without React. The hook below is the thin reactive wrapper.
export interface DirectoryData {
  goals: ReadonlyArray<{ id: string; title: string }>
  channels: ReadonlyArray<{ id: string; title: string }>
  agents: ReadonlyArray<{ id: string; alias?: string }>
  members: ReadonlyArray<{ principalId: string; displayName: string | null }>
  operatorId: string
}

export function buildDirectory(d: DirectoryData): Directory {
  const goal = new Map(d.goals.map((g) => [g.id, g.title?.trim() || null]))
  const channel = new Map(d.channels.map((c) => [c.id, c.title?.trim() || null]))
  const agent = new Map(d.agents.map((a) => [a.id, a.alias?.trim() || null]))
  const member = new Map(d.members.map((m) => [m.principalId, m.displayName?.trim() || null]))

  const agentLabel = (id: string): string => agent.get(id) || 'Agent'
  const memberName = (pid: string): string =>
    pid === d.operatorId ? 'You'
      : pid.startsWith('voice:') ? pid.slice('voice:'.length)
        : member.get(pid) || 'Member'

  return {
    goalTitle: (id) => goal.get(id) || 'Untitled goal',
    channelName: (id) => (id === 'global' ? 'General' : channel.get(id) || 'Channel'),
    agentLabel,
    memberName,
    nameFor: (pid) =>
      agent.has(pid)
        ? { label: agentLabel(pid), kind: 'agent' }
        : { label: memberName(pid), kind: 'human' },
  }
}

export function useDirectory(): Directory {
  const wsId = useActiveWorkspaceId() ?? ''
  const goals = useGoals(wsId)
  const channels = useChannels()
  const agents = useAgents()
  const members = useWorkspaceMembers()
  const operatorId = getOperatorId()
  return useMemo(
    () =>
      buildDirectory({
        goals: goals.data ?? [],
        channels: channels.data ?? [],
        agents: agents.data ?? [],
        members: members.data ?? [],
        operatorId,
      }),
    [goals.data, channels.data, agents.data, members.data, operatorId],
  )
}
