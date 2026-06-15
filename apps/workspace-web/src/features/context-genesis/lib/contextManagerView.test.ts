// Context Manager (CM3) — pure view-model unit test.
import { describe, it, expect } from 'vitest'
import { worldOfKind, groupContextsByWorld, mergeCandidatesFor } from './contextManagerView'
import type { ContextRow, ContextKind, ContextStatus } from './types'

const ctx = (id: string, kind: ContextKind, status: ContextStatus = 'active', mergedInto: string | null = null): ContextRow => ({
  id, ownerPrincipalId: 'owner', kind, label: id, status, sensitivityDefault: 'normal',
  confidence: status === 'proposed' ? 0.7 : null, workspaceRef: null, mergedInto,
  discovery: {}, validFrom: '2026-06-09T00:00:00Z', validTo: null, createdAt: '2026-06-09T00:00:00Z', updatedAt: '2026-06-09T00:00:00Z',
})

describe('contextManagerView', () => {
  it('maps kinds to worlds (personal/household → personal; rest → professional)', () => {
    expect(worldOfKind('personal')).toBe('personal')
    expect(worldOfKind('household')).toBe('personal')
    expect(worldOfKind('venture')).toBe('professional')
    expect(worldOfKind('client')).toBe('professional')
  })

  it('groups by world, drops merged-away contexts, and proposes first', () => {
    const groups = groupContextsByWorld([
      ctx('Nomik', 'venture', 'active'),
      ctx('Personal', 'personal', 'active'),
      ctx('NewClient', 'client', 'proposed'),
      ctx('Gone', 'venture', 'active', 'Nomik'), // merged away → hidden
    ])
    expect(groups.map((g) => g.world)).toEqual(['personal', 'professional'])
    const pro = groups.find((g) => g.world === 'professional')!
    expect(pro.contexts.map((c) => c.id)).toEqual(['NewClient', 'Nomik']) // proposed first; Gone dropped
  })

  it('merge candidates are same-world, live, non-archived, and exclude self', () => {
    const all = [
      ctx('Nomik', 'venture'),
      ctx('INKA', 'venture'),
      ctx('Old', 'venture', 'archived'),
      ctx('Personal', 'personal'),
      ctx('Merged', 'venture', 'active', 'Nomik'),
    ]
    const cands = mergeCandidatesFor(all[1], all).map((c) => c.id) // candidates for INKA
    expect(cands).toEqual(['Nomik']) // not self, not archived Old, not personal, not merged-away
  })
})
