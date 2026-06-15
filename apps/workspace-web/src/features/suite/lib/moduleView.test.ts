import { describe, it, expect } from 'vitest'
import { stateMeta, sortModules, moduleAction } from './moduleView'
import type { ModuleState } from '../api/types'

const mod = (id: string, state: ModuleState) => ({ id, name: id, state })

describe('stateMeta', () => {
  it('enabled → Open, actionable', () => {
    expect(stateMeta('on')).toMatchObject({ label: 'Enabled', tone: 'on', cta: 'Open', actionable: true })
  })
  it('locked → Upgrade, actionable (the upsell)', () => {
    expect(stateMeta('locked')).toMatchObject({ tone: 'locked', cta: 'Upgrade', actionable: true })
  })
  it('soon → no CTA, inert', () => {
    expect(stateMeta('soon')).toMatchObject({ cta: null, actionable: false })
  })
  it('stripped maps defensively to an inert tile (it never reaches the client)', () => {
    expect(stateMeta('stripped').actionable).toBe(false)
  })
})

describe('moduleAction', () => {
  it('entitled + installed → Open', () => {
    expect(moduleAction('on', true)).toEqual({ label: 'Open', intent: 'open' })
  })
  it('entitled + NOT installed → Install', () => {
    expect(moduleAction('on', false)).toEqual({ label: 'Install', intent: 'install' })
    expect(moduleAction('on', undefined)).toEqual({ label: 'Install', intent: 'install' })
  })
  it('locked → Upgrade', () => {
    expect(moduleAction('locked', false)).toEqual({ label: 'Upgrade', intent: 'upgrade' })
  })
  it('soon / stripped → no action', () => {
    expect(moduleAction('soon', false)).toEqual({ label: null, intent: 'none' })
    expect(moduleAction('stripped', false)).toEqual({ label: null, intent: 'none' })
  })
})

describe('sortModules', () => {
  it('orders enabled → locked → soon, then by name', () => {
    const out = sortModules([
      mod('finance', 'soon'), mod('crm', 'on'), mod('analytics', 'locked'), mod('support', 'on'),
    ])
    expect(out.map((m) => m.id)).toEqual(['crm', 'support', 'analytics', 'finance'])
  })
  it('does not mutate the input', () => {
    const input = [mod('b', 'soon'), mod('a', 'on')]
    sortModules(input)
    expect(input.map((m) => m.id)).toEqual(['b', 'a'])
  })
})
