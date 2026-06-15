// Context Manager (05c CM3) — pure view-model. Groups the owner's context partition
// into the two worlds (personal · professional), drops contexts already merged away,
// and computes the same-world merge candidates for a given context. No I/O, no React —
// the page is a thin consumer. (The wired verbs are confirm + merge; rename/split/
// sensitivity/archive land when their APIs do — CM3 follow-ups.)
import type { ContextRow, ContextKind, World } from './types'

// types.ts §3: personal|household → personal world; the rest → professional.
export function worldOfKind(kind: ContextKind): World {
  return kind === 'personal' || kind === 'household' ? 'personal' : 'professional'
}

export const WORLD_LABEL: Record<World, string> = {
  personal: 'Personal',
  professional: 'Professional',
}

// Human label for a context kind (the card's sublabel under the name). Keyed by
// string: the backend enum (personal·household·venture·engagement·role) has drifted
// from the FE ContextKind type — map both; callers fall back to the raw kind.
export const KIND_LABEL: Record<string, string> = {
  personal: 'personal life',
  household: 'household',
  venture: 'venture',
  engagement: 'client engagement',
  role: 'role',
  work: 'work',
  team: 'team',
  client: 'client engagement',
  org: 'organization',
}

export interface ContextWorldGroup {
  world: World
  label: string
  contexts: ContextRow[]
}

/** A context is "live" in the manager if it hasn't been merged away. Archived
 *  (dormant) contexts stay visible (dimmed) so their history is never lost. */
function isLive(c: ContextRow): boolean {
  return c.mergedInto === null
}

/** Group the live contexts by world; proposed first (they need a decision), then
 *  active, then archived/dormant. Empty worlds are dropped. */
export function groupContextsByWorld(rows: readonly ContextRow[]): ContextWorldGroup[] {
  const rank: Record<ContextRow['status'], number> = { proposed: 0, active: 1, archived: 2 }
  const live = rows.filter(isLive)
  return (['personal', 'professional'] as World[])
    .map((world) => ({
      world,
      label: WORLD_LABEL[world],
      contexts: live
        .filter((c) => worldOfKind(c.kind) === world)
        .sort((a, b) => rank[a.status] - rank[b.status] || a.label.localeCompare(b.label)),
    }))
    .filter((g) => g.contexts.length > 0)
}

/** Same-world, non-archived, other contexts a context can be merged INTO. Merge
 *  only ever collapses within a world (you never merge personal into professional). */
export function mergeCandidatesFor(ctx: ContextRow, all: readonly ContextRow[]): ContextRow[] {
  return all.filter(
    (c) => c.id !== ctx.id && isLive(c) && c.status !== 'archived' && worldOfKind(c.kind) === worldOfKind(ctx.kind),
  )
}
