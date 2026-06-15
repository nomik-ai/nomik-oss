// Reach matrix (09-governance f38) — "who can touch what", made legible. PURE derivation
// over the active bindings: a connector's reach is fully decided by its SCOPE (personal vs
// workspace) per the one PEP (ConnectionResolver). Two fixed conceptual rows — money/
// destructive (always a human) + private memory (only you) — teach the cross-cutting rules
// so the surface is never blank and reads even with zero connectors. No I/O, no React.

import type { ConnectorBinding, CatalogEntry } from '../api/connectionsApi'

// One of the five principal lenses the wall is read through (f38 columns).
export type ReachColumnKey = 'you' | 'teamAgents' | 'autonomous' | 'otherMembers' | 'otherOrg'

export const REACH_COLUMNS: ReadonlyArray<{ key: ReachColumnKey; label: string; sub?: string }> = [
  { key: 'you', label: 'You', sub: 'private' },
  { key: 'teamAgents', label: 'Team agents' },
  { key: 'autonomous', label: 'Autonomous', sub: 'no human' },
  { key: 'otherMembers', label: 'Other members' },
  { key: 'otherOrg', label: 'Other org' },
]

// A cell verdict + the short reason the spec prints next to it.
export type ReachVerdict = 'yes' | 'no' | 'gated'
export interface ReachCell { verdict: ReachVerdict; note?: string }

export type ReachKind = 'personal' | 'workspace' | 'money' | 'memory'

export interface ReachRow {
  id: string
  label: string          // "Stripe", "Refund / charge", "Private memory"
  kind: ReachKind
  kindLabel: string      // "personal" | "workspace" | "money" | "private"
  cells: Record<ReachColumnKey, ReachCell>
}

const yes = (note?: string): ReachCell => ({ verdict: 'yes', note })
const no = (note?: string): ReachCell => ({ verdict: 'no', note })
const gated = (note?: string): ReachCell => ({ verdict: 'gated', note })

// Personal connector — bound to you; team agents only on grant; autonomous fail-closed (f38 a1/a2).
function personalCells(): Record<ReachColumnKey, ReachCell> {
  return {
    you: yes(),
    teamAgents: gated('if granted'),
    autonomous: no('fail-closed'),
    otherMembers: no(),
    otherOrg: no(),
  }
}

// Workspace-shared connector — every member + their agents in the space; autonomous on shared only.
function workspaceCells(): Record<ReachColumnKey, ReachCell> {
  return {
    you: yes(),
    teamAgents: yes('shared'),
    autonomous: yes('shared only'),
    otherMembers: yes('in space'),
    otherOrg: no(),
  }
}

/** Build the matrix rows: one per active binding (by scope) + the two fixed rule rows. */
export function buildReachMatrix(
  bindings: readonly ConnectorBinding[],
  catalog: readonly CatalogEntry[],
): ReachRow[] {
  const nameOf = new Map(catalog.map((c) => [c.kind, c.displayName]))
  const active = bindings.filter((b) => b.status === 'active')

  const connectorRows: ReachRow[] = active.map((b) => {
    const personal = !!b.boundPrincipalId
    const base = nameOf.get(b.kind) ?? b.kind
    const label = b.label ? `${base} · ${b.label}` : base
    return personal
      ? { id: b.id, label, kind: 'personal', kindLabel: 'personal', cells: personalCells() }
      : { id: b.id, label, kind: 'workspace', kindLabel: 'workspace', cells: workspaceCells() }
  })

  // Personal rows first (the "what reaches MY data" story), then workspace, then the rules.
  connectorRows.sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === 'personal' ? -1 : 1))

  // Fixed conceptual rows — always present (f38 annotations 3+1): money/destructive always
  // stops for a human across every column; private memory is yours alone.
  const ruleRows: ReachRow[] = [
    {
      id: '__money__', label: 'Refund / charge / send', kind: 'money', kindLabel: 'money',
      cells: {
        you: gated(), teamAgents: gated(), autonomous: gated('always human'),
        otherMembers: gated(), otherOrg: no(),
      },
    },
    {
      id: '__memory__', label: 'Private memory', kind: 'memory', kindLabel: 'private',
      cells: { you: yes(), teamAgents: no(), autonomous: no(), otherMembers: no(), otherOrg: no() },
    },
  ]

  return [...connectorRows, ...ruleRows]
}
