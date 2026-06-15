import { describe, it, expect } from 'vitest'
import { activeTaskByOwner, costByAgent, agentStatusTone, buildFleet, groupFleetIntoSections } from './fleetRoster'
import type { BoardTask } from '@/features/board/api/types'
import type { CostRollupRow } from '@/features/cost/api/types'

const task = (taskId: string, state: string, owners: string[], extra: Partial<BoardTask> = {}): BoardTask => ({
  taskId, channelId: 'global', goalId: null, workflowRunId: null, parentTaskId: null,
  title: taskId, state, priority: null, owners, crew: [], createdBy: null, creator: null, createdAt: null, updatedAt: null, ...extra,
})
const costRow = (key: string, costUsd: number): CostRollupRow => ({ key, costUsd, tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, rowCount: 1 })

describe('activeTaskByOwner', () => {
  it('maps each owner to their freshest non-done task (input is updatedAt-desc)', () => {
    const m = activeTaskByOwner([
      task('fresh', 'in_progress', ['ag1']),
      task('older', 'open', ['ag1']),       // ag1 already has fresher → ignored
      task('shipped', 'done', ['ag2']),      // done is not "doing-now"
    ])
    expect(m.get('ag1')!.taskId).toBe('fresh')
    expect(m.has('ag2')).toBe(false)
  })
  it('a task with multiple owners is the current task for each', () => {
    const m = activeTaskByOwner([task('shared', 'claimed', ['ag1', 'ag2'])])
    expect(m.get('ag1')!.taskId).toBe('shared')
    expect(m.get('ag2')!.taskId).toBe('shared')
  })
})

describe('costByAgent', () => {
  it('keys spend by agent id', () => {
    const m = costByAgent([costRow('ag1', 2.5), costRow('ag2', 0)])
    expect(m.get('ag1')).toBe(2.5)
    expect(m.get('ag2')).toBe(0)
  })
})

describe('agentStatusTone', () => {
  it('maps statuses to tones, defaulting unknown → idle', () => {
    expect(agentStatusTone('active')).toBe('active')
    expect(agentStatusTone('paused')).toBe('idle')
    expect(agentStatusTone('stopped')).toBe('off')
    expect(agentStatusTone('mystery')).toBe('idle')
    expect(agentStatusTone(null)).toBe('none')
  })
})

describe('buildFleet', () => {
  const agents = [
    { id: 'ag1', name: 'Oracle', role: 'oracle', status: 'active' },
    { id: 'ag2', name: 'Collector', role: 'ar', status: 'paused' },
  ]
  const members = [{ principalId: 'h1', displayName: 'Ada', email: 'ada@x.io', role: 'owner' }]

  it('joins agents + humans, deriving doing-now + cost-today', () => {
    const cost = costByAgent([costRow('ag1', 5), costRow('ag2', 1)])
    const active = activeTaskByOwner([task('Chase invoices', 'in_progress', ['ag2'], { goalId: 'g1' })])
    const fleet = buildFleet(agents, members, cost, active)

    // agents first (sorted by cost desc: ag1=5 then ag2=1), then humans
    expect(fleet.map((r) => r.id)).toEqual(['ag1', 'ag2', 'h1'])
    expect(fleet[0]).toMatchObject({ kind: 'agent', name: 'Oracle', costToday: 5, doingNow: null })
    expect(fleet[1]).toMatchObject({ kind: 'agent', costToday: 1, doingNow: 'Chase invoices', goalId: 'g1' })
    expect(fleet[2]).toMatchObject({ kind: 'human', name: 'Ada', role: 'owner', status: null, costToday: 0 })
  })

  it('falls back to email when a human has no display name; 0 cost when an agent has none', () => {
    const fleet = buildFleet([{ id: 'ag9', name: 'Solo', status: 'active' }], [{ principalId: 'h2', displayName: null, email: 'bo@x.io', role: 'member' }], new Map(), new Map())
    expect(fleet.find((r) => r.id === 'ag9')!.costToday).toBe(0)
    expect(fleet.find((r) => r.id === 'h2')!.name).toBe('bo@x.io')
  })
})

describe('groupFleetIntoSections (P4 squad-grouping)', () => {
  const label = (id: string) => (({ tmplEng: 'Engineering', tmplGro: 'Growth' } as Record<string, string>)[id] ?? `Squad ${id.slice(0, 4)}`)
  const agentRow = (id: string, cost: number, squadId: string | null) =>
    buildFleet([{ id, name: id, status: 'active', squadId }], [], costByAgent([costRow(id, cost)]), new Map())[0]

  it('buckets agents by squad, then other-agents, then people; squads ordered by total spend', () => {
    const rows = [
      agentRow('a', 3, 'tmplGro'),
      agentRow('b', 5, 'tmplEng'),
      agentRow('c', 2, 'tmplEng'),
      agentRow('d', 1, null),
      { id: 'h1', kind: 'human' as const, name: 'Ada', role: 'owner', status: null, costToday: 0, doingNow: null, goalId: null, squadId: null },
    ]
    const sections = groupFleetIntoSections(rows, label)
    expect(sections.map((s) => s.label)).toEqual(['Engineering', 'Growth', 'Other agents', 'People'])
    expect(sections[0].rows.map((r) => r.id)).toEqual(['b', 'c'])
    expect(sections.map((s) => s.kind)).toEqual(['squad', 'squad', 'ungrouped', 'people'])
  })

  it('omits empty sections — an all-squad fleet shows no ungrouped/people headers', () => {
    expect(groupFleetIntoSections([agentRow('a', 1, 'tmplEng')], label).map((s) => s.kind)).toEqual(['squad'])
  })

  it('falls back to a short label for an unknown squad id', () => {
    expect(groupFleetIntoSections([agentRow('a', 1, 'zzz99999')], label)[0].label).toBe('Squad zzz9')
  })
})
