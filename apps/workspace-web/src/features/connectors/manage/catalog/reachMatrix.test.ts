// Reach matrix (f38) — pure derivation unit test.
import { describe, it, expect } from 'vitest'
import { buildReachMatrix } from './reachMatrix'
import type { ConnectorBinding, CatalogEntry } from '../api/connectionsApi'

const cat = (kind: string, displayName: string): CatalogEntry =>
  ({ kind, displayName, authModes: [], scopes: [], configured: true, inbound: false } as unknown as CatalogEntry)

const bind = (id: string, kind: string, opts: Partial<ConnectorBinding> = {}): ConnectorBinding =>
  ({
    id, workspaceId: 'w', kind, authMode: 'oauth', status: 'active',
    credentialsVaultRef: null, tierDetected: null, lastValidatedAt: null, lastUsedAt: null,
    createdAt: '2026-06-09T00:00:00Z', boundPrincipalId: null, label: null, ...opts,
  } as unknown as ConnectorBinding)

describe('buildReachMatrix', () => {
  it('always includes the two rule rows, even with zero connectors', () => {
    const rows = buildReachMatrix([], [])
    expect(rows.map((r) => r.id)).toEqual(['__money__', '__memory__'])
    const money = rows.find((r) => r.id === '__money__')!
    expect(money.cells.autonomous.verdict).toBe('gated') // always a human
    expect(money.cells.otherOrg.verdict).toBe('no')
    const mem = rows.find((r) => r.id === '__memory__')!
    expect(mem.cells.you.verdict).toBe('yes')
    expect(mem.cells.teamAgents.verdict).toBe('no')
  })

  it('a workspace binding is reachable by team/autonomous/other-members, never other-org', () => {
    const rows = buildReachMatrix([bind('b1', 'shopify')], [cat('shopify', 'Shopify')])
    const r = rows.find((x) => x.id === 'b1')!
    expect(r.label).toBe('Shopify')
    expect(r.kind).toBe('workspace')
    expect(r.cells.you.verdict).toBe('yes')
    expect(r.cells.teamAgents.verdict).toBe('yes')
    expect(r.cells.autonomous.verdict).toBe('yes')
    expect(r.cells.otherMembers.verdict).toBe('yes')
    expect(r.cells.otherOrg.verdict).toBe('no')
  })

  it('a personal binding is you-only: team needs a grant, autonomous is fail-closed', () => {
    const rows = buildReachMatrix([bind('b2', 'stripe', { boundPrincipalId: 'u1', label: 'live' })], [cat('stripe', 'Stripe')])
    const r = rows.find((x) => x.id === 'b2')!
    expect(r.label).toBe('Stripe · live')
    expect(r.kind).toBe('personal')
    expect(r.cells.you.verdict).toBe('yes')
    expect(r.cells.teamAgents.verdict).toBe('gated')
    expect(r.cells.autonomous.verdict).toBe('no')
    expect(r.cells.autonomous.note).toBe('fail-closed')
    expect(r.cells.otherMembers.verdict).toBe('no')
  })

  it('excludes non-active bindings and sorts personal before workspace', () => {
    const rows = buildReachMatrix(
      [
        bind('ws', 'shopify'),
        bind('me', 'gmail', { boundPrincipalId: 'u1' }),
        bind('dead', 'github', { status: 'revoked' }),
      ],
      [cat('shopify', 'Shopify'), cat('gmail', 'Gmail'), cat('github', 'GitHub')],
    )
    const connectorIds = rows.filter((r) => !r.id.startsWith('__')).map((r) => r.id)
    expect(connectorIds).toEqual(['me', 'ws']) // personal first, revoked dropped
  })
})
