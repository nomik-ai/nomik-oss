import { describe, it, expect } from 'vitest'
import { LANES, boardLaneBuckets, isDroppableLane, distinctChannels, distinctGoals, priorityMeta, stateLabel, stateTone } from './boardLanes'
import type { BoardTask } from '../api/types'

const task = (taskId: string, state: string, channelId = 'global', extra: Partial<BoardTask> = {}): BoardTask => ({
  taskId, channelId, goalId: null, workflowRunId: null, parentTaskId: null,
  title: taskId, state, priority: null, owners: [], crew: [], createdBy: null, creator: null, createdAt: null, updatedAt: null,
  ...extra,
})

describe('stateLabel / stateTone', () => {
  it('uses the canonical lane label + tone for known states', () => {
    expect(stateLabel('in_progress')).toBe('In progress')
    expect(stateTone('done')).toBe('success')
    expect(stateTone('blocked')).toBe('warning')
  })
  it('humanizes an unknown KV state with a neutral tone', () => {
    expect(stateLabel('on_hold')).toBe('On hold')
    expect(stateTone('on_hold')).toBe('neutral')
  })
})

describe('boardLaneBuckets', () => {
  it('returns every canonical lane (empty ones included) in flow order', () => {
    const lanes = boardLaneBuckets([])
    expect(lanes.map((l) => l.key)).toEqual(LANES.map((l) => l.key))
    expect(lanes.every((l) => l.tasks.length === 0)).toBe(true)
  })
  it('buckets tasks by state and preserves input order within a lane', () => {
    const lanes = boardLaneBuckets([task('a', 'in_progress'), task('b', 'open'), task('c', 'in_progress')])
    const inProg = lanes.find((l) => l.key === 'in_progress')!
    expect(inProg.tasks.map((t) => t.taskId)).toEqual(['a', 'c'])
    expect(lanes.find((l) => l.key === 'open')!.tasks.map((t) => t.taskId)).toEqual(['b'])
  })
  it('carries the board display label + tone onto each canonical lane', () => {
    const inProg = boardLaneBuckets([]).find((l) => l.key === 'in_progress')!
    expect(inProg.label).toBe('In progress')
    expect(inProg.tone).toBe('active')
  })
  it('collects unknown states into a trailing "Other" lane only when present', () => {
    expect(boardLaneBuckets([task('a', 'open')]).some((l) => l.label === 'Other')).toBe(false)
    const lanes = boardLaneBuckets([task('a', 'open'), task('z', 'frozen')])
    const other = lanes[lanes.length - 1]
    expect(other.label).toBe('Other')
    expect(other.tone).toBe('neutral')
    expect(other.tasks.map((t) => t.taskId)).toEqual(['z'])
  })
})

describe('isDroppableLane', () => {
  it('accepts the canonical states and rejects the "Other" / unknown lane', () => {
    expect(LANES.every((l) => isDroppableLane(l.key))).toBe(true)
    expect(isDroppableLane('__uncategorized__')).toBe(false)
    expect(isDroppableLane('frozen')).toBe(false)
  })
})

describe('distinctChannels', () => {
  it('lists distinct channels, global first then sorted', () => {
    const got = distinctChannels([task('a', 'open', 'grp.zed'), task('b', 'open', 'global'), task('c', 'open', 'grp.abc'), task('d', 'open', 'global')])
    expect(got).toEqual(['global', 'grp.abc', 'grp.zed'])
  })
})

describe('distinctGoals', () => {
  it('lists distinct linked goal ids in board (insertion) order, skipping unlinked tasks', () => {
    const got = distinctGoals([
      task('a', 'open', 'global', { goalId: 'g2' }),
      task('b', 'open', 'global', { goalId: null }),
      task('c', 'open', 'global', { goalId: 'g1' }),
      task('d', 'open', 'global', { goalId: 'g2' }),
    ])
    expect(got).toEqual(['g2', 'g1'])
  })
  it('is empty when nothing is goal-linked', () => {
    expect(distinctGoals([task('a', 'open'), task('b', 'done')])).toEqual([])
  })
})

describe('priorityMeta', () => {
  it('normalizes known priorities', () => {
    expect(priorityMeta('high')).toEqual({ label: 'High', tone: 'high' })
    expect(priorityMeta('MEDIUM')).toEqual({ label: 'Med', tone: 'med' })
    expect(priorityMeta('low')).toEqual({ label: 'Low', tone: 'low' })
  })
  it('returns null for no priority and passes through an unknown one', () => {
    expect(priorityMeta(null)).toBeNull()
    expect(priorityMeta('urgent')).toEqual({ label: 'urgent', tone: 'med' })
  })
})
