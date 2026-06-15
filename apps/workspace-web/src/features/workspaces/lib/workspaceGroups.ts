// next-UX P1 (spaces) — group a flat workspace roster into the three spatial levels for the
// switcher. Pure + generic so it's unit-testable without React and reusable by any roster consumer.
//
// Order is fixed org → team → personal (broadest scope to narrowest = most-private last), and
// empty levels are dropped so a solo user with only a private space sees one ungrouped section.

export type WorkspaceLevel = 'org' | 'team' | 'personal'

export interface LevelMeta {
  level: WorkspaceLevel
  label: string
  /** lucide icon name — the component picks the actual icon; the lib stays React-free. */
  icon: 'Hexagon' | 'Building2' | 'Lock'
}

const LEVELS: Record<WorkspaceLevel, LevelMeta> = {
  org: { level: 'org', label: 'Organization', icon: 'Hexagon' },
  team: { level: 'team', label: 'Team spaces', icon: 'Building2' },
  personal: { level: 'personal', label: 'Private', icon: 'Lock' },
}

const ORDER: WorkspaceLevel[] = ['org', 'team', 'personal']

/** Map a workspace `kind` to its level. Unknown / absent ⇒ 'team' (the column default). */
export function levelOf(kind: string | undefined): WorkspaceLevel {
  return kind === 'personal' || kind === 'org' ? kind : 'team'
}

export function levelMeta(level: WorkspaceLevel): LevelMeta {
  return LEVELS[level]
}

export interface WorkspaceGroup<T> extends LevelMeta {
  items: T[]
}

/** Partition the roster into ordered, non-empty level groups. Generic over any row carrying `kind`. */
export function groupWorkspacesByKind<T extends { kind?: string }>(workspaces: readonly T[]): WorkspaceGroup<T>[] {
  const buckets: Record<WorkspaceLevel, T[]> = { org: [], team: [], personal: [] }
  for (const w of workspaces) buckets[levelOf(w.kind)].push(w)
  return ORDER.filter((lvl) => buckets[lvl].length > 0).map((lvl) => ({ ...LEVELS[lvl], items: buckets[lvl] }))
}

// next-UX P5 (v1.5) — the space switcher is scoped to the current org: picking an
// org narrows the space list to that org, and entering an org means switching into
// one of its spaces (the active workspace's `orgId` IS the org context).

/** Scope a roster to an org context for the space switcher: that org's spaces
 *  PLUS your personal spaces (which belong to no org and are always yours). A
 *  null/undefined org (no current org resolved — e.g. a personal space when you
 *  belong to several orgs) returns the full roster, so the user is never stranded. */
export function scopeWorkspacesToOrg<T extends { orgId?: string | null; kind?: string }>(
  workspaces: readonly T[],
  orgId: string | null | undefined,
): T[] {
  if (!orgId) return [...workspaces]
  return workspaces.filter((w) => w.orgId === orgId || levelOf(w.kind) === 'personal')
}

/** The space to enter when switching INTO an org — the most-recently-accessed
 *  space in that org, else the first one found. Null when you have no space there
 *  (the caller then falls back to the org's detail page). */
export function defaultWorkspaceForOrg<
  T extends { id: string; orgId?: string | null; lastAccessedAt?: string | null },
>(workspaces: readonly T[], orgId: string): T | null {
  const inOrg = workspaces.filter((w) => w.orgId === orgId)
  if (inOrg.length === 0) return null
  // Max by lastAccessedAt; `>` (not `>=`) keeps the first on ties → stable.
  return inOrg.reduce((best, w) => ((w.lastAccessedAt ?? '') > (best.lastAccessedAt ?? '') ? w : best))
}
