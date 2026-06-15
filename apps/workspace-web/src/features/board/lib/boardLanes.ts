// next-UX P3 (M3), frame f11 — pure presentation helpers for the crew Kanban. Keeps the page JSX
// dumb: bucket tasks into ordered state lanes (unknown states never vanish), derive the by-channel
// filter from the loaded tasks (no separate channels read), and humanize channel/priority. No DOM,
// no React — unit-tested in boardLanes.test.ts.
//
// records↔board convergence: the lane bucketing rides the SHARED records view-model (groupByField on a
// single_select), so the board and the Records-plane kanban group cards through the same tested engine.

import { groupByField, UNCATEGORIZED } from '@/shared/records-view/recordViews'
import type { FieldDef, RecordListRow } from '@/shared/records-view/types'
import type { BoardTask } from '../api/types'

export type LaneTone = 'neutral' | 'info' | 'active' | 'warning' | 'success'

export interface Lane {
  key: string
  label: string
  tone: LaneTone
}

// Flow order, left → right. The read-model `state` is a free string mirroring KV, so a task whose
// state isn't one of these collects in a trailing "Other" lane rather than disappearing.
export const LANES: Lane[] = [
  { key: 'open', label: 'Open', tone: 'neutral' },
  { key: 'claimed', label: 'Claimed', tone: 'info' },
  { key: 'in_progress', label: 'In progress', tone: 'active' },
  { key: 'in_review', label: 'In review', tone: 'active' },
  { key: 'blocked', label: 'Blocked', tone: 'warning' },
  { key: 'done', label: 'Done', tone: 'success' },
]

const laneByKey = new Map(LANES.map((l) => [l.key, l]))

export type LaneBadgeVariant = 'outline' | 'secondary' | 'default' | 'warning' | 'success'
/** Lane tone → Badge variant — shared by the kanban headers, the table state cell, and the detail drawer. */
export const LANE_BADGE: Record<LaneTone, LaneBadgeVariant> = {
  neutral: 'outline', info: 'secondary', active: 'default', warning: 'warning', success: 'success',
}

/** The display label for a state — the canonical lane label, else the free KV string humanized. */
export function stateLabel(state: string): string {
  return laneByKey.get(state)?.label ?? state.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
}
/** The badge tone for a state — the canonical lane tone, else neutral (unknown KV state). */
export function stateTone(state: string): LaneTone {
  return laneByKey.get(state)?.tone ?? 'neutral'
}

// The promoted single_select the board lanes by — the field the SHARED groupByField groups on. Options
// are the canonical states in flow order, so groupByField returns the lanes in LANES order; a task whose
// KV state isn't one of these collects in groupByField's trailing Uncategorized lane (surfaced as "Other").
export const STATE_FIELD: FieldDef = {
  key: 'state', type: 'single_select', label: 'State', options: LANES.map((l) => l.key), sortable: true,
}

export interface LaneBucket extends Lane {
  tasks: BoardTask[]
}

/** Bucket tasks into the ordered canonical lanes by state, THROUGH the shared records view-model
 *  (groupByField on STATE_FIELD). Every canonical lane is returned (empty ones included, so the flow is
 *  always visible); an "Other" lane is appended only when some task carries an unrecognized state. Within
 *  a lane, tasks keep the API order (updatedAt desc). */
export function boardLaneBuckets(tasks: BoardTask[]): LaneBucket[] {
  const byId = new Map(tasks.map((t) => [t.taskId, t]))
  const rows: RecordListRow[] = tasks.map((t) => ({ id: t.taskId, values: { state: t.state } }))
  return groupByField(rows, STATE_FIELD).map((lane) => {
    const meta = lane.key === UNCATEGORIZED ? { label: 'Other', tone: 'neutral' as LaneTone } : laneByKey.get(lane.key)
    return {
      key: lane.key,
      label: meta?.label ?? lane.key,
      tone: meta?.tone ?? 'neutral',
      tasks: lane.rows.map((r) => byId.get(r.id)!),
    }
  })
}

/** Whether a lane key is a real, droppable task state — the trailing "Other" lane (unknown states) is
 *  not a valid drop/keyboard-move target, since there's no canonical state to write. */
export const isDroppableLane = (key: string): boolean => laneByKey.has(key)

/** The distinct channel scopes present, 'global' first then the rest sorted — drives the by-channel
 *  filter without a separate channels read (the board's own tasks tell us which channels are live). */
export function distinctChannels(tasks: BoardTask[]): string[] {
  return [...new Set(tasks.map((t) => t.channelId))].sort((a, b) =>
    a === 'global' ? -1 : b === 'global' ? 1 : a.localeCompare(b),
  )
}

/** The distinct goal ids attributed to the loaded tasks (insertion order = the board's own task
 *  order, so the chips track recency). Drives the by-goal filter without a separate read — the
 *  board's tasks tell us which goals have live work. Unlinked tasks (goalId null) are surfaced
 *  separately by the page's "No goal" affordance, not here. */
export function distinctGoals(tasks: BoardTask[]): string[] {
  return [...new Set(tasks.flatMap((t) => (t.goalId ? [t.goalId] : [])))]
}

export interface PriorityMeta {
  label: string
  tone: 'low' | 'med' | 'high'
}

/** Normalize the free-string priority to a display chip. null/unknown → null (no chip). */
export function priorityMeta(priority: string | null): PriorityMeta | null {
  if (!priority) return null
  switch (priority.toLowerCase()) {
    case 'high': return { label: 'High', tone: 'high' }
    case 'low': return { label: 'Low', tone: 'low' }
    case 'medium':
    case 'med': return { label: 'Med', tone: 'med' }
    default: return { label: priority, tone: 'med' }
  }
}
