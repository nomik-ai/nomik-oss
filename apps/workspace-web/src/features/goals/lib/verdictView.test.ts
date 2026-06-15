import { describe, it, expect } from 'vitest'
import { completionMeta, achievementMeta, verdictHeadline } from './verdictView'
import type { GoalVerdict } from '../api/types'

const verdict = (completion: GoalVerdict['completion'], achievement: GoalVerdict['achievement']): GoalVerdict => ({
  completion, achievement, shipped: { done: 0, total: 0 }, metric: null, note: null,
})

describe('axis meta', () => {
  it('maps completion to a label + tone', () => {
    expect(completionMeta('success')).toEqual({ label: 'Completed', badge: 'success' })
    expect(completionMeta('partial').badge).toBe('warning')
    expect(completionMeta('missed').badge).toBe('outline')
  })
  it('maps achievement to a label + tone', () => {
    expect(achievementMeta('hit')).toEqual({ label: 'Hit target', badge: 'success' })
    expect(achievementMeta('miss').label).toBe('No movement')
    expect(achievementMeta('unmeasured')).toEqual({ label: 'Not measured', badge: 'secondary' })
  })
})

describe('verdictHeadline (the 2-D quadrants)', () => {
  it('names the win', () => {
    expect(verdictHeadline(verdict('success', 'hit'))).toBe('Win — shipped and moved the needle')
  })
  it('treats "shipped but no movement" as a first-class, blameless verdict', () => {
    expect(verdictHeadline(verdict('success', 'miss'))).toBe('Shipped, but no movement')
  })
  it('reads cleanly when achievement is unmeasured (the dormant axis)', () => {
    expect(verdictHeadline(verdict('success', 'unmeasured'))).toBe('Shipped')
    expect(verdictHeadline(verdict('partial', 'unmeasured'))).toBe('Partly shipped')
    expect(verdictHeadline(verdict('missed', 'unmeasured'))).toBe('Not completed')
  })
  it('separates output from outcome on the partial / missed rows', () => {
    expect(verdictHeadline(verdict('partial', 'hit'))).toBe('Partly shipped — and it moved')
    expect(verdictHeadline(verdict('partial', 'miss'))).toBe('Partly shipped, no movement')
    expect(verdictHeadline(verdict('missed', 'hit'))).toBe('Not completed — but the metric moved')
  })
})
