import { describe, it, expect } from 'vitest'
import {
  indexContexts, worldOfContext, worldOfContexts, sensitivityOfContexts,
  buildLabelMap, buildGraph, buildProfile,
} from './projectionView'
import type { ContextRow, ProjectedView, ProjectedEdge, ProjectedEntity } from './types'

function ctx(id: string, kind: ContextRow['kind'], sens: ContextRow['sensitivityDefault'] = 'normal'): ContextRow {
  return {
    id, kind, label: id, ownerPrincipalId: 'owner', status: 'active', sensitivityDefault: sens,
    confidence: 0.9, workspaceRef: null, mergedInto: null, discovery: {},
    validFrom: '2026-01-01', validTo: null, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }
}

const CTX = [ctx('p1', 'personal', 'personal'), ctx('h1', 'household'), ctx('v1', 'venture'), ctx('c1', 'client')]
const IDX = indexContexts(CTX)

const entity = (recordId: string, contexts: string[], objectType = 'person'): ProjectedEntity => ({ recordId, objectType, contexts })
const edge = (e: Partial<ProjectedEdge> & Pick<ProjectedEdge, 'id' | 'subject' | 'predicate'>): ProjectedEdge => ({ object: null, value: null, ...e })

function view(entities: ProjectedEntity[], edges: ProjectedEdge[]): ProjectedView {
  return {
    scope: { principalId: 'owner', principalType: 'human', contexts: ['p1', 'v1'], topicRecordId: null, depth: 'facts', sensitivityCeiling: 'sensitive', temporal: 'current', ownerPrincipalId: 'owner', excludeOwnerOnly: false },
    contexts: ['p1', 'h1', 'v1', 'c1'],
    counts: { entities: entities.length, edges: edges.length, knowledge: 0 },
    entities, edges, knowledge: [], clamp: { contextsDropped: [], hopsClamped: 0 },
  }
}

describe('worldOfContext / worldOfContexts (D1)', () => {
  it('personal + household → personal; venture/client/etc → professional; unknown → null', () => {
    expect(worldOfContext('p1', IDX)).toBe('personal')
    expect(worldOfContext('h1', IDX)).toBe('personal')
    expect(worldOfContext('v1', IDX)).toBe('professional')
    expect(worldOfContext('c1', IDX)).toBe('professional')
    expect(worldOfContext('missing', IDX)).toBeNull()
  })
  it('an entity in BOTH worlds (or neither) is neutral', () => {
    expect(worldOfContexts(['p1'], IDX)).toBe('personal')
    expect(worldOfContexts(['v1'], IDX)).toBe('professional')
    expect(worldOfContexts(['p1', 'v1'], IDX)).toBeNull()
    expect(worldOfContexts([], IDX)).toBeNull()
  })
})

describe('sensitivityOfContexts', () => {
  it('takes the strictest sensitivity across the entity contexts', () => {
    expect(sensitivityOfContexts(['p1', 'v1'], IDX)).toBe('personal') // p1 is personal-sensitivity
    expect(sensitivityOfContexts(['v1', 'c1'], IDX)).toBe('normal')
  })
})

describe('buildLabelMap — labels project from name-class facts (G4)', () => {
  it('uses a name fact, else a humanised objectType fallback', () => {
    const labels = buildLabelMap(
      [edge({ id: 'e1', subject: 'r1', predicate: 'display_name', value: 'Monika Klein' })],
      [entity('r1', ['p1']), entity('r2', ['v1'], 'organization')],
    )
    expect(labels.get('r1')).toBe('Monika Klein')
    expect(labels.get('r2')).toMatch(/^Organization /) // fallback humanises the objectType
  })
})

describe('buildGraph (G4)', () => {
  const v = view(
    [entity('you-co', ['v1'], 'organization'), entity('monika', ['p1']), entity('client-a', ['c1'], 'organization')],
    [
      edge({ id: 'n1', subject: 'monika', predicate: 'name', value: 'Monika' }),
      edge({ id: 'n2', subject: 'you-co', predicate: 'company_name', value: 'Nomik' }),
      edge({ id: 'r1', subject: 'monika', predicate: 'spouse', object: 'you-co' }), // a relationship (placed→placed)
      edge({ id: 'b1', subject: 'monika', predicate: 'balance', value: '€2.95M' }), // a property fact, not a link
    ],
  )

  it('places YOU at the centre and colours/positions the two worlds left vs right', () => {
    const g = buildGraph(v, IDX)
    const you = g.nodes.find((n) => n.isYou)!
    expect(you.x).toBe(g.width / 2)
    const monika = g.nodes.find((n) => n.recordId === 'monika')!
    const company = g.nodes.find((n) => n.recordId === 'you-co')!
    expect(monika.world).toBe('personal')
    expect(monika.x).toBeLessThan(g.width / 2) // personal world sits left of the seam
    expect(company.world).toBe('professional')
    expect(company.x).toBeGreaterThan(g.width / 2) // professional sits right
  })

  it('labels nodes from name facts and only draws links between placed nodes', () => {
    const g = buildGraph(v, IDX)
    expect(g.nodes.find((n) => n.recordId === 'monika')!.label).toBe('Monika')
    expect(g.links).toHaveLength(1)
    expect(g.links[0]).toMatchObject({ from: 'monika', to: 'you-co', label: 'spouse' })
  })

  it('caps node count and reports the hidden remainder', () => {
    const many = Array.from({ length: 30 }, (_, i) => entity(`r${i}`, ['v1'], 'organization'))
    const g = buildGraph(view(many, []), IDX)
    expect(g.nodes.filter((n) => !n.isYou).length).toBeLessThanOrEqual(16)
    expect(g.hidden).toBe(30 - 16)
  })
})

describe('buildProfile (G5)', () => {
  it('returns value-facts (not name facts), carrying world · sensitivity · confidence, salient first', () => {
    const v = view(
      [entity('monika', ['p1']), entity('co', ['v1'], 'organization')],
      [
        edge({ id: 'n1', subject: 'monika', predicate: 'name', value: 'Monika' }), // name fact → excluded
        edge({ id: 'p1', subject: 'monika', predicate: 'home', value: 'Grand Baie', confidence: 0.8 }),
        edge({ id: 'p2', subject: 'co', predicate: 'role', value: 'founder', confidence: 0.95 }),
        edge({ id: 'r1', subject: 'monika', predicate: 'spouse', object: 'co' }), // relationship → not a profile row
      ],
    )
    const props = buildProfile(v, IDX)
    expect(props.map((p) => p.predicate)).toEqual(['home', 'role']) // name + relationship excluded
    const home = props.find((p) => p.predicate === 'home')!
    expect(home.world).toBe('personal')
    expect(home.sensitivity).toBe('personal') // from p1's personal-sensitivity context
    const role = props.find((p) => p.predicate === 'role')!
    expect(role.world).toBe('professional')
    // personal-sensitivity row sorts above the normal-sensitivity row
    expect(props[0].predicate).toBe('home')
    // each property carries its subject record id so the provenance drawer can drill into it (G6)
    expect(home.subjectRecordId).toBe('monika')
    expect(role.subjectRecordId).toBe('co')
  })
})
