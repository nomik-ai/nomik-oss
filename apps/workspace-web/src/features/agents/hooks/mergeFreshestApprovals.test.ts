import { describe, it, expect } from 'vitest'
import type { ApprovalRecord } from '@nomik/platform'
import { mergeFreshestApprovals, lastActivityAt } from './useApprovals'

// Minimal ApprovalRecord factory — only the fields the merge reads.
function rec(p: Partial<ApprovalRecord> & { id: string; status: ApprovalRecord['status']; createdAt: string }): ApprovalRecord {
  return {
    workspaceId: 'ws',
    requesterId: 'a-1',
    action: { kind: 'agent.hire', summary: 'Hire a CFO' },
    riskCategory: 'org',
    gateLevel: 'approval',
    evidence: { summary: 'Hire a CFO' },
    audit: [],
    backend: 'pg',
    ...p,
  } as ApprovalRecord
}

describe('mergeFreshestApprovals', () => {
  it('a terminal PG copy beats a STALE pending board copy (the "click does nothing" bug)', () => {
    const id = 'a-cfo'
    const boardPending = rec({ id, status: 'pending', createdAt: '2026-06-11T19:37:00Z' })
    const pgFailed = rec({ id, status: 'failed', createdAt: '2026-06-11T19:37:00Z', failedAt: '2026-06-11T19:43:00Z' })
    const merged = mergeFreshestApprovals([boardPending], [pgFailed])
    expect(merged).toHaveLength(1)
    expect(merged[0].status).toBe('failed') // PG (later failedAt) wins — card no longer looks actionable
  })

  it('a just-resolved board copy still beats a stale PG poll (board fresher — unchanged behaviour)', () => {
    const id = 'a-x'
    const pgStale = rec({ id, status: 'pending', createdAt: '2026-06-11T19:37:00Z' })
    const boardExecuted = rec({ id, status: 'executed', createdAt: '2026-06-11T19:37:00Z', executedAt: '2026-06-11T19:38:00Z' })
    const merged = mergeFreshestApprovals([boardExecuted], [pgStale])
    expect(merged).toHaveLength(1)
    expect(merged[0].status).toBe('executed')
  })

  it('dedupes by id and keeps distinct ids from both sources', () => {
    const merged = mergeFreshestApprovals(
      [rec({ id: 'a', status: 'pending', createdAt: '2026-06-11T10:00:00Z' })],
      [rec({ id: 'b', status: 'approved', createdAt: '2026-06-11T11:00:00Z' })],
    )
    expect(new Set(merged.map((m) => m.id))).toEqual(new Set(['a', 'b']))
  })

  it('lastActivityAt picks the latest stamped timestamp, not createdAt', () => {
    const t = lastActivityAt(rec({ id: 'a', status: 'failed', createdAt: '2026-06-11T19:37:00Z', failedAt: '2026-06-11T19:43:00Z' }))
    expect(t).toBe(Date.parse('2026-06-11T19:43:00Z'))
  })
})
