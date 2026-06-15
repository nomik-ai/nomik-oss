import { describe, it, expect } from 'vitest'
import { comparatorSymbol, formatMetricValue, metricTargetLabel, metricSummary, achievementView, metricMovement } from './metricView'
import type { GoalMetric } from '../api/types'

const metric = (over: Partial<GoalMetric> = {}): GoalMetric => ({
  key: 'backlog', label: 'Open tickets', target: 50, comparator: '<=', source: 'manual', unit: 'count', baseline: 120, ...over,
})

describe('comparatorSymbol', () => {
  it('renders the math symbol', () => {
    expect(comparatorSymbol('<=')).toBe('≤')
    expect(comparatorSymbol('>=')).toBe('≥')
    expect(comparatorSymbol('==')).toBe('=')
  })
})

describe('formatMetricValue', () => {
  it('thousands-separates and respects the unit position', () => {
    expect(formatMetricValue(1200, null)).toBe('1,200')
    expect(formatMetricValue(1200, '$')).toBe('$1,200')
    expect(formatMetricValue(38, '%')).toBe('38%')
    expect(formatMetricValue(225, '¢')).toBe('225¢')
    expect(formatMetricValue(50, 'count')).toBe('50 count')
  })
  it('keeps fractional values to 2 dp', () => {
    expect(formatMetricValue(12.5, 'ms')).toBe('12.5 ms')
  })
})

describe('target + summary labels', () => {
  it('restates the target as a goal', () => {
    expect(metricTargetLabel(metric())).toBe('≤ 50 count')
    expect(metricTargetLabel(metric({ comparator: '>=', target: 1000, unit: '$' }))).toBe('≥ $1,000')
  })
  it('summarises label + target for a card', () => {
    expect(metricSummary(metric())).toBe('Open tickets · ≤ 50 count')
  })
})

describe('achievementView', () => {
  it('maps each achievement to a label + tone', () => {
    expect(achievementView('hit')).toEqual({ label: 'Hit', tone: 'positive' })
    expect(achievementView('miss')).toEqual({ label: 'Missed', tone: 'negative' })
    expect(achievementView('unmeasured')).toEqual({ label: 'Unmeasured', tone: 'neutral' })
  })
})

describe('metricMovement', () => {
  it('shows the baseline → value delta when a baseline exists', () => {
    expect(metricMovement(metric({ baseline: 120 }), 38)).toEqual({ from: 120, to: 38, delta: -82, deltaLabel: '−82 count' })
    expect(metricMovement(metric({ baseline: 100, unit: '$' }), 140).deltaLabel).toBe('+$40')
  })
  it('returns no delta when there is no baseline', () => {
    expect(metricMovement(metric({ baseline: null }), 38)).toEqual({ from: null, to: 38, delta: null, deltaLabel: null })
  })
})
