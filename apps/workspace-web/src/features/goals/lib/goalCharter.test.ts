import { describe, it, expect } from 'vitest'
import { readObjective, withObjective } from './goalCharter'

describe('readObjective', () => {
  it('reads a non-blank string, trims it, rejects everything else', () => {
    expect(readObjective({ objective: 'Ship the billing portal' })).toBe('Ship the billing portal')
    expect(readObjective({ objective: '  trimmed  ' })).toBe('trimmed')
    expect(readObjective({ objective: '   ' })).toBeNull()
    expect(readObjective({ objective: 42 })).toBeNull()
    expect(readObjective({})).toBeNull()
    expect(readObjective(null)).toBeNull()
    expect(readObjective(undefined)).toBeNull()
  })
})

describe('withObjective', () => {
  it('sets a trimmed objective without disturbing other charter keys', () => {
    expect(withObjective({ budgetUsd: 1500, deadline: '2026-07-01' }, '  Win the bet  '))
      .toEqual({ budgetUsd: 1500, deadline: '2026-07-01', objective: 'Win the bet' })
  })

  it('removes the key when cleared (blank/null) — no stale field left behind', () => {
    expect(withObjective({ objective: 'old', budgetUsd: 1500 }, null)).toEqual({ budgetUsd: 1500 })
    expect(withObjective({ objective: 'old' }, '   ')).toEqual({})
  })

  it('returns a new object (does not mutate the input charter)', () => {
    const charter = { objective: 'a' }
    const next = withObjective(charter, 'b')
    expect(next).toEqual({ objective: 'b' })
    expect(charter).toEqual({ objective: 'a' })
  })
})
