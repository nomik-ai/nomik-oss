import { describe, it, expect } from 'vitest'
import { filterPaletteItems, fuzzyScore } from './paletteFilter'

const items = [
  { label: 'general', sub: 'channel' },
  { label: 'design', sub: 'channel' },
  { label: 'dana', sub: 'direct message' },
  { label: 'devin', sub: 'direct message' },
  { label: 'Board', sub: 'tasks & approvals' },
  { label: 'Event Trace', sub: 'all activity' },
]

describe('filterPaletteItems', () => {
  it('returns the first `limit` items for an empty query', () => {
    expect(filterPaletteItems(items, '')).toEqual(items)
    expect(filterPaletteItems(items, '   ')).toEqual(items)
  })

  it('respects a custom limit', () => {
    expect(filterPaletteItems(items, '', 3)).toHaveLength(3)
  })

  it('matches the label case-insensitively', () => {
    expect(filterPaletteItems(items, 'BOARD')).toEqual([{ label: 'Board', sub: 'tasks & approvals' }])
    expect(filterPaletteItems(items, 'da')).toEqual([{ label: 'dana', sub: 'direct message' }])
  })

  it('matches the sub field case-insensitively', () => {
    const matches = filterPaletteItems(items, 'Direct')
    expect(matches.map((i) => i.label)).toEqual(['dana', 'devin'])
  })

  it('matches if EITHER label OR sub contains the query', () => {
    const r = filterPaletteItems(items, 'channel')
    expect(r.map((i) => i.label).sort()).toEqual(['design', 'general'])
  })

  it('returns empty when nothing matches', () => {
    expect(filterPaletteItems(items, 'xyzzy')).toEqual([])
  })

  it('handles items without a sub field', () => {
    const slim = [{ label: 'Settings' }, { label: 'Help' }]
    expect(filterPaletteItems(slim, 'set')).toEqual([{ label: 'Settings' }])
  })

  it('trims whitespace around the query', () => {
    expect(filterPaletteItems(items, '  dana  ')).toHaveLength(1)
  })

  it('ranks exact > prefix > substring > subsequence', () => {
    const sample = [
      { label: 'team-design' },           // substring of "design"
      { label: 'design' },                // exact
      { label: 'design-system' },         // prefix
      { label: 'develop your eye now' },  // subsequence d-e-s-i-g-n via spaces? no — "develop your" has d,e but not s
    ]
    const r = filterPaletteItems(sample, 'design').map((i) => i.label)
    expect(r[0]).toBe('design')
    expect(r[1]).toBe('design-system')
    expect(r[2]).toBe('team-design')
  })

  it('subsequence matches when chars appear in order with gaps', () => {
    const sample = [{ label: 'Workflow Editor' }, { label: 'Workspace Files' }]
    const r = filterPaletteItems(sample, 'wfe')
    expect(r.map((i) => i.label)).toContain('Workflow Editor')
  })
})

describe('fuzzyScore', () => {
  it('returns 1.0 for an exact match (case-insensitive)', () => {
    expect(fuzzyScore('general', 'general')).toBe(1)
    expect(fuzzyScore('General', 'GENERAL')).toBe(1)
  })

  it('returns ~0.85 for a prefix match', () => {
    expect(fuzzyScore('general', 'gen')).toBe(0.85)
  })

  it('returns ~0.7 for a substring match with position penalty', () => {
    const early = fuzzyScore('general-channel', 'channel')
    const late = fuzzyScore('aaaaaaaa-channel', 'channel')
    expect(early).toBeGreaterThan(0)
    expect(early).toBeGreaterThan(late) // earlier position scores higher
  })

  it('returns 0.3 for a subsequence-only match', () => {
    expect(fuzzyScore('workflow-editor', 'wfe')).toBe(0.3)
  })

  it('returns 0 for no match', () => {
    expect(fuzzyScore('general', 'xyz')).toBe(0)
  })

  it('returns 0 for empty query', () => {
    expect(fuzzyScore('general', '')).toBe(0)
  })
})
