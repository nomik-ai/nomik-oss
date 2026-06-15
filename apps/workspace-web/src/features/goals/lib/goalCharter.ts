// next-UX (frame 10, the Goal HUB definition) — the goal's aligned objective lives on the free JSONB
// charter (charter.objective), the budget's and deadline's twin: no migration, set on the HUB, read by
// the HUB. The richer ALIGN charter (restatement/assumptions/plan) is the Oracle-driven increment;
// this is the one human-editable charter text. Pure parsing + merge; unit-tested.

/** Read the objective off a goal's charter — tolerant of the free JSONB (non-string/blank → null). */
export function readObjective(charter: Record<string, unknown> | null | undefined): string | null {
  const v = charter?.objective
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** Merge an objective into a charter for a PATCH — sets the trimmed text, or removes the key when
 *  cleared (blank), so a cleared objective leaves no stale field. Preserves the other charter keys
 *  (budgetUsd/deadline). Returns a new object. */
export function withObjective(charter: Record<string, unknown> | null | undefined, objective: string | null): Record<string, unknown> {
  const next = { ...(charter ?? {}) }
  const trimmed = objective?.trim()
  if (trimmed) next.objective = trimmed
  else delete next.objective
  return next
}
