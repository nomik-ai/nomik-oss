import { describe, it, expect } from 'vitest'
import { distinctRoles, toDirectoryRows } from './directoryView'
import type { DirectoryMember } from '../types'

const m = (over: Partial<DirectoryMember>): DirectoryMember => ({
  principalId: 'p', type: 'human', displayName: null, email: null,
  sharedSpaces: [], hasPrivateSpace: false, ...over,
})

const space = (name: string, role: 'owner' | 'admin' | 'member') => ({ workspaceId: name, name, role })

describe('distinctRoles', () => {
  it('dedupes and orders owner → admin → member', () => {
    const member = m({ sharedSpaces: [space('a', 'member'), space('b', 'owner'), space('c', 'member')] })
    expect(distinctRoles(member)).toEqual(['owner', 'member'])
  })
  it('empty for a member with no shared spaces', () => {
    expect(distinctRoles(m({}))).toEqual([])
  })
})

describe('toDirectoryRows', () => {
  it('puts the viewer first (matched by email), then sorts the rest alphabetically by label', () => {
    const rows = toDirectoryRows(
      [
        m({ principalId: 'zoe', displayName: 'Zoe', email: 'zoe@x.test' }),
        m({ principalId: 'me', displayName: 'Me', email: 'ME@x.test' }),
        m({ principalId: 'ada', displayName: 'Ada', email: 'ada@x.test' }),
      ],
      'me@x.test',
    )
    expect(rows.map((r) => r.principalId)).toEqual(['me', 'ada', 'zoe'])
    expect(rows[0].isSelf).toBe(true)
  })

  it('builds a display label: name → email → id slice', () => {
    const rows = toDirectoryRows(
      [
        m({ principalId: 'a', displayName: '  Ada  ' }),
        m({ principalId: 'b', displayName: null, email: 'b@x.test' }),
        m({ principalId: 'c0ffeecafe-rest', displayName: null, email: null }),
      ],
      undefined,
    )
    const byId = Object.fromEntries(rows.map((r) => [r.principalId, r.displayLabel]))
    expect(byId['a']).toBe('Ada')
    expect(byId['b']).toBe('b@x.test')
    expect(byId['c0ffeecafe-rest']).toBe('c0ffeeca')
  })

  it('carries the privacy boolean + the shared-space names (never an id-as-link)', () => {
    const rows = toDirectoryRows([m({ sharedSpaces: [space('Acme', 'admin')], hasPrivateSpace: true })], undefined)
    expect(rows[0].hasPrivateSpace).toBe(true)
    expect(rows[0].spaceNames).toEqual(['Acme'])
    expect(rows[0].roles).toEqual(['admin'])
  })
})
