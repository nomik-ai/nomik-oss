import { describe, it, expect } from 'vitest'
import { levelOf, groupWorkspacesByKind, scopeWorkspacesToOrg, defaultWorkspaceForOrg } from './workspaceGroups'

const ws = (id: string, kind?: string) => ({ id, name: id, kind })
const wso = (id: string, kind: string, orgId: string | null, lastAccessedAt?: string) =>
  ({ id, name: id, kind, orgId, lastAccessedAt })

describe('levelOf', () => {
  it('maps known kinds and defaults the rest to team', () => {
    expect(levelOf('personal')).toBe('personal')
    expect(levelOf('org')).toBe('org')
    expect(levelOf('team')).toBe('team')
    expect(levelOf(undefined)).toBe('team')
    expect(levelOf('garbage')).toBe('team')
  })
})

describe('groupWorkspacesByKind', () => {
  it('orders org → team → personal and drops empty levels', () => {
    const groups = groupWorkspacesByKind([
      ws('p1', 'personal'),
      ws('t1', 'team'),
      ws('o1', 'org'),
      ws('t2', 'team'),
    ])
    expect(groups.map((g) => g.level)).toEqual(['org', 'team', 'personal'])
    expect(groups.find((g) => g.level === 'team')!.items.map((w) => w.id)).toEqual(['t1', 't2'])
    expect(groups.find((g) => g.level === 'org')!.label).toBe('Organization')
  })

  it('a solo user with only a private space sees exactly one group', () => {
    const groups = groupWorkspacesByKind([ws('p1', 'personal')])
    expect(groups).toHaveLength(1)
    expect(groups[0].level).toBe('personal')
    expect(groups[0].icon).toBe('Lock')
  })

  it('rows with absent kind fall into team', () => {
    const groups = groupWorkspacesByKind([ws('legacy')])
    expect(groups).toHaveLength(1)
    expect(groups[0].level).toBe('team')
  })

  it('preserves input order within a level', () => {
    const groups = groupWorkspacesByKind([ws('b', 'team'), ws('a', 'team')])
    expect(groups[0].items.map((w) => w.id)).toEqual(['b', 'a'])
  })

  it('empty roster ⇒ no groups', () => {
    expect(groupWorkspacesByKind([])).toEqual([])
  })
})

describe('scopeWorkspacesToOrg', () => {
  const roster = [
    wso('a-home', 'org', 'orgA'),
    wso('a-team', 'team', 'orgA'),
    wso('b-team', 'team', 'orgB'),
    wso('priv', 'personal', null),
  ]

  it('keeps the org’s spaces + personal, drops other orgs’ spaces', () => {
    expect(scopeWorkspacesToOrg(roster, 'orgA').map((w) => w.id)).toEqual(['a-home', 'a-team', 'priv'])
    expect(scopeWorkspacesToOrg(roster, 'orgB').map((w) => w.id)).toEqual(['b-team', 'priv'])
  })

  it('personal spaces are always kept (they belong to no org)', () => {
    expect(scopeWorkspacesToOrg(roster, 'orgB').some((w) => w.id === 'priv')).toBe(true)
  })

  it('no current org ⇒ full roster (never strands the user)', () => {
    expect(scopeWorkspacesToOrg(roster, null).map((w) => w.id)).toEqual(roster.map((w) => w.id))
    expect(scopeWorkspacesToOrg(roster, undefined)).toHaveLength(4)
  })
})

describe('defaultWorkspaceForOrg', () => {
  const roster = [
    wso('a1', 'team', 'orgA', '2026-06-01T00:00:00Z'),
    wso('a2', 'team', 'orgA', '2026-06-10T00:00:00Z'), // most recent in orgA
    wso('b1', 'team', 'orgB', '2026-06-11T00:00:00Z'),
    wso('priv', 'personal', null),
  ]

  it('returns the most-recently-accessed space in the org', () => {
    expect(defaultWorkspaceForOrg(roster, 'orgA')!.id).toBe('a2')
    expect(defaultWorkspaceForOrg(roster, 'orgB')!.id).toBe('b1')
  })

  it('falls back to the first space when none have a timestamp', () => {
    const noTs = [wso('x', 'team', 'orgC'), wso('y', 'team', 'orgC')]
    expect(defaultWorkspaceForOrg(noTs, 'orgC')!.id).toBe('x')
  })

  it('returns null when you have no space in the org', () => {
    expect(defaultWorkspaceForOrg(roster, 'orgZ')).toBeNull()
  })
})
