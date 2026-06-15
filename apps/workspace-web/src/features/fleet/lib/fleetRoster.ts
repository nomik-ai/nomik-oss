// next-UX P3 (M3), frame 08 (fleet) — pure helpers for the unified fleet roster. The roster is a
// READ-JOIN with no assignment table: humans (workspace members) + agents (the agents-api roster),
// each row carrying what they're doing-now and their cost-today, both DERIVED live — doing-now from
// board ownership (owners × task), cost-today from the cost_rollup. No DOM, no React; unit-tested.

import type { BoardTask } from '@/features/board/api/types'
import type { CostRollupRow } from '@/features/cost/api/types'

// Structural inputs (kept decoupled from the full Agent/WorkspaceMember types so the join is trivially
// testable and doesn't drag manage/members internals into this leaf).
export interface FleetAgentInput {
  id: string
  name: string
  role?: string | null
  status: string
  /** next-UX P4 — the squad (source template id) this agent belongs to; null = ungrouped. */
  squadId?: string | null
}
export interface FleetMemberInput {
  principalId: string
  displayName: string | null
  email: string
  role: string
}

export interface FleetRow {
  id: string
  kind: 'human' | 'agent'
  name: string
  role: string | null
  /** Agent runtime status; null for humans. */
  status: string | null
  /** Today's spend in USD (agents only; 0 for humans). */
  costToday: number
  /** The agent's current active task title (derived from board ownership), or null. */
  doingNow: string | null
  /** That task's goal id, or null — dormant until the goal_id producer lands (agent-runtime). */
  goalId: string | null
  /** next-UX P4 — the squad (source template id) this agent belongs to; null for humans + ungrouped agents. */
  squadId: string | null
}

/** Map each owner → their CURRENT task: the freshest non-done task they own. Board tasks arrive
 *  updatedAt-desc, so the first owner-match is the most recent. Done tasks aren't "doing-now". */
export function activeTaskByOwner(tasks: BoardTask[]): Map<string, BoardTask> {
  const byOwner = new Map<string, BoardTask>()
  for (const t of tasks) {
    if (t.state === 'done') continue
    for (const owner of t.owners) if (!byOwner.has(owner)) byOwner.set(owner, t)
  }
  return byOwner
}

/** agentId → today's spend, from a cost_rollup grouped by agent (key = agent id). */
export function costByAgent(rows: CostRollupRow[]): Map<string, number> {
  return new Map(rows.map((r) => [r.key, r.costUsd]))
}

/** A coarse tone for the agent status dot. Tolerant of unknown statuses (→ 'idle'). */
export function agentStatusTone(status: string | null): 'active' | 'idle' | 'off' | 'none' {
  if (!status) return 'none'
  switch (status) {
    case 'active': return 'active'
    case 'paused': return 'idle'
    case 'stopped':
    case 'archived':
    case 'error': return 'off'
    default: return 'idle'
  }
}

/** Join the four sources into one roster. Agents first (the active doers), then humans; within each
 *  group, highest cost-today first, then name. Decoupled inputs → pure + testable. */
export function buildFleet(
  agents: FleetAgentInput[],
  members: FleetMemberInput[],
  cost: Map<string, number>,
  active: Map<string, BoardTask>,
): FleetRow[] {
  const agentRows: FleetRow[] = agents.map((a) => {
    const t = active.get(a.id)
    return {
      id: a.id, kind: 'agent', name: a.name, role: a.role ?? null, status: a.status,
      costToday: cost.get(a.id) ?? 0, doingNow: t?.title ?? null, goalId: t?.goalId ?? null,
      squadId: a.squadId ?? null,
    }
  })
  const humanRows: FleetRow[] = members.map((m) => ({
    id: m.principalId, kind: 'human', name: m.displayName || m.email, role: m.role,
    status: null, costToday: 0, doingNow: null, goalId: null, squadId: null,
  }))
  const order = (a: FleetRow, b: FleetRow) => b.costToday - a.costToday || a.name.localeCompare(b.name)
  return [...agentRows.sort(order), ...humanRows.sort(order)]
}

// next-UX P4 (frame 08) — squad grouping. Buckets the roster into sections: one per squad (agents
// sharing a squadId), then an "ungrouped agents" bucket (agents without a squad), then "people"
// (humans). Each section keeps buildFleet's cost-desc order. `squadLabel` resolves a squadId →
// a human name (the template catalog); an unresolved id falls back to a short form. Sections with
// no rows are omitted. Pure — unit-tested.
export interface FleetSection {
  key: string
  label: string
  kind: 'squad' | 'ungrouped' | 'people'
  rows: FleetRow[]
}

export function groupFleetIntoSections(rows: FleetRow[], squadLabel: (squadId: string) => string): FleetSection[] {
  const squads = new Map<string, FleetRow[]>()
  const ungrouped: FleetRow[] = []
  const people: FleetRow[] = []
  for (const r of rows) {
    if (r.kind === 'human') people.push(r)
    else if (r.squadId) { (squads.get(r.squadId) ?? squads.set(r.squadId, []).get(r.squadId)!).push(r) }
    else ungrouped.push(r)
  }
  const sections: FleetSection[] = []
  // Squads in descending total spend (the busiest squad leads), stable by label.
  const squadEntries = [...squads.entries()].sort((a, b) => {
    const spend = (rs: FleetRow[]) => rs.reduce((s, r) => s + r.costToday, 0)
    return spend(b[1]) - spend(a[1]) || squadLabel(a[0]).localeCompare(squadLabel(b[0]))
  })
  for (const [squadId, rs] of squadEntries) {
    sections.push({ key: `squad:${squadId}`, label: squadLabel(squadId), kind: 'squad', rows: rs })
  }
  if (ungrouped.length) sections.push({ key: 'ungrouped', label: 'Other agents', kind: 'ungrouped', rows: ungrouped })
  if (people.length) sections.push({ key: 'people', label: 'People', kind: 'people', rows: people })
  return sections
}
