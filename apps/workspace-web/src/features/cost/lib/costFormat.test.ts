import { describe, it, expect } from 'vitest'
import { formatUsd, formatTokens, formatDayKey, summarizeRollup, cacheHitRate, formatPct } from './costFormat'
import type { CostRollupRow } from '../api/types'

const row = (key: string, costUsd: number, tokensIn = 0, tokensOut = 0, rowCount = 1): CostRollupRow => ({
  key, costUsd, tokensIn, tokensOut, tokensCacheRead: 0, tokensCacheWrite: 0, rowCount,
})

describe('formatUsd', () => {
  it('renders cents with thousands grouping', () => {
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(12.5)).toBe('$12.50')
    expect(formatUsd(1234.5)).toBe('$1,234.50')
  })
  it('keeps precision for sub-cent NUMERIC(14,6) spend (never a misleading $0.00)', () => {
    expect(formatUsd(0.0004)).toBe('$0.0004')
    expect(formatUsd(0.005)).toBe('$0.0050')
  })
  it('tolerates NaN/Infinity → $0.00', () => {
    expect(formatUsd(NaN)).toBe('$0.00')
    expect(formatUsd(Infinity)).toBe('$0.00')
  })
})

describe('formatTokens', () => {
  it('is compact across magnitudes', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(500)).toBe('500')
    expect(formatTokens(1234)).toBe('1.2k')
    expect(formatTokens(23456)).toBe('23k')
    expect(formatTokens(3_400_000)).toBe('3.4M')
    expect(formatTokens(34_000_000)).toBe('34M')
  })
  it('floors negatives/non-finite to 0', () => {
    expect(formatTokens(-5)).toBe('0')
    expect(formatTokens(NaN)).toBe('0')
  })
})

describe('formatDayKey', () => {
  it('humanizes an ISO day', () => {
    expect(formatDayKey('2026-06-01')).toBe('Jun 1')
    expect(formatDayKey('2026-12-25')).toBe('Dec 25')
  })
  it('passes through an unparseable key', () => {
    expect(formatDayKey('not-a-date')).toBe('not-a-date')
  })
})

describe('summarizeRollup', () => {
  it('sorts by spend desc and stamps each row’s share of total', () => {
    const bars = summarizeRollup([row('a', 1), row('b', 3), row('c', 2)], 6)
    expect(bars.map((b) => b.key)).toEqual(['b', 'c', 'a'])
    expect(bars[0].pct).toBeCloseTo(0.5)
    expect(bars[2].pct).toBeCloseTo(1 / 6)
  })
  it('avoids divide-by-zero when total is 0', () => {
    const bars = summarizeRollup([row('a', 0)], 0)
    expect(bars[0].pct).toBe(0)
  })
  it('resolves labels via labelFor, falling back to the raw key', () => {
    const bars = summarizeRollup([row('g1', 5), row('none', 1)], 6, (k) =>
      k === 'g1' ? 'Ship billing' : k === 'none' ? 'No goal' : undefined,
    )
    expect(bars[0].label).toBe('Ship billing')
    expect(bars[1].label).toBe('No goal')
  })
  it('preserves token + turn fields on each bar', () => {
    const bars = summarizeRollup([row('a', 2, 10, 5, 3)], 2)
    expect(bars[0]).toMatchObject({ tokensIn: 10, tokensOut: 5, rowCount: 3 })
  })
})

describe('cacheHitRate', () => {
  it('is cache_read / (cache_read + cache_write + input)', () => {
    // 900 read / (900 + 100 + 1000) = 0.45
    expect(cacheHitRate({ tokensIn: 1000, tokensCacheRead: 900, tokensCacheWrite: 100 })).toBeCloseTo(0.45)
  })
  it('is null when there is no input-side traffic (avoids a misleading 0%)', () => {
    expect(cacheHitRate({ tokensIn: 0, tokensCacheRead: 0, tokensCacheWrite: 0 })).toBeNull()
  })
  it('is 0 when nothing was ever cached but input flowed', () => {
    expect(cacheHitRate({ tokensIn: 500, tokensCacheRead: 0, tokensCacheWrite: 0 })).toBe(0)
  })
})

describe('formatPct', () => {
  it('renders a ratio as a whole percent', () => {
    expect(formatPct(0.45)).toBe('45%')
    expect(formatPct(0)).toBe('0%')
    expect(formatPct(1)).toBe('100%')
  })
  it('renders null as an em-dash', () => {
    expect(formatPct(null)).toBe('—')
  })
})
