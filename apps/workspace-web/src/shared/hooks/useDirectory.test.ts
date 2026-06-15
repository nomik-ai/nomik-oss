import { describe, it, expect } from 'vitest'
import { buildDirectory } from './useDirectory'

const dir = buildDirectory({
  goals: [{ id: 'g1', title: 'Ship billing' }],
  channels: [{ id: 'c1', title: 'checkout' }],
  agents: [{ id: 'a1', alias: 'Atlas' }, { id: 'a2', alias: '  ' }],
  members: [{ principalId: 'p1', displayName: 'Mara' }, { principalId: 'p2', displayName: null }],
  operatorId: 'op',
})

const UUID = '213d9fa7-4edb-4901-ad6e-bfec0a6fd042'

describe('buildDirectory', () => {
  it('resolves known ids to names', () => {
    expect(dir.goalTitle('g1')).toBe('Ship billing')
    expect(dir.channelName('c1')).toBe('checkout')
    expect(dir.agentLabel('a1')).toBe('Atlas')
    expect(dir.memberName('p1')).toBe('Mara')
  })

  it('NEVER returns a raw id for an unknown — the load-bearing invariant', () => {
    for (const v of [dir.goalTitle(UUID), dir.channelName(UUID), dir.agentLabel(UUID), dir.memberName(UUID)]) {
      expect(v).not.toContain(UUID)
      expect(v).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/)
    }
    expect(dir.goalTitle(UUID)).toBe('Untitled goal')
    expect(dir.memberName(UUID)).toBe('Member')
  })

  it('special-cases the operator, voice callers, and the global channel', () => {
    expect(dir.memberName('op')).toBe('You')
    expect(dir.memberName('voice:+15551234567')).toBe('+15551234567')
    expect(dir.channelName('global')).toBe('General')
  })

  it('falls back when a name is blank/null', () => {
    expect(dir.agentLabel('a2')).toBe('Agent')
    expect(dir.memberName('p2')).toBe('Member')
  })

  it('nameFor tags kind for crew/avatars', () => {
    expect(dir.nameFor('a1')).toEqual({ label: 'Atlas', kind: 'agent' })
    expect(dir.nameFor('p1')).toEqual({ label: 'Mara', kind: 'human' })
    expect(dir.nameFor('op')).toEqual({ label: 'You', kind: 'human' })
  })
})
