// Staged OAuth scope — request the NARROWEST scope that does the job, escalate only when
// its value is already visible (progressive consent). The net-new control behind Context
// Genesis's two-stage Gmail grant (CONTEXT-GENESIS §7.1): `gmail.metadata` (headers only,
// the fast pass) → `gmail.readonly` (bodies, the deep read) — re-asked, never up-front.
//
// Pure + connector-agnostic: a `ScopeStageLadder` maps a named stage to its exact scope set;
// the consumer (the connector OAuth flow) seals the requested scopes in the signed state and
// records what was granted on the binding. Enforcement of "do I have the scope I need?" is a
// plain set check the resource server (the sweep job) runs before any privileged read.

/** A named ladder of escalating scope sets. Earlier stages are strict subsets of later ones
 *  in capability, but that is a convention the author upholds — this module only resolves. */
export interface ScopeStageLadder {
  readonly [stage: string]: readonly string[];
}

/** Resolve a stage name to its exact scope set. Throws on an unknown stage (a typo'd stage
 *  must fail loud, never silently request nothing). */
export function scopesForStage(ladder: ScopeStageLadder, stage: string): readonly string[] {
  const scopes = ladder[stage];
  if (!scopes) throw new Error(`unknown scope stage "${stage}" (known: ${Object.keys(ladder).join(', ') || 'none'})`);
  return scopes;
}

/** Whether `stage` exists in the ladder. */
export function isStageKnown(ladder: ScopeStageLadder, stage: string): boolean {
  return Object.prototype.hasOwnProperty.call(ladder, stage);
}

/** The scopes in `required` that are NOT yet granted — empty array = no escalation needed.
 *  The resource server calls this before a privileged read; a non-empty result means
 *  "re-ask for these before proceeding". */
export function missingScopes(granted: readonly string[], required: readonly string[]): string[] {
  return required.filter((s) => !granted.includes(s));
}

/** True when ANY required scope is still ungranted (escalation must be requested). */
export function needsEscalation(granted: readonly string[], required: readonly string[]): boolean {
  return missingScopes(granted, required).length > 0;
}
