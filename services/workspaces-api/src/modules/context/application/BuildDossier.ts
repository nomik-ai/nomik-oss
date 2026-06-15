// 🔵 APPLICATION LAYER — P3/B+C build a context's engagement dossier. Reuses the SINGLE clamped awareness
// read (project()) — the dossier never touches the raw graph — folds it into the structured inside
// (assembleDossier), and lets the model write the "where it stands + next move" narrative on top. Pure
// orchestration over ports (hermetic): `project` returns the clamped view; `synthesizer` (optional) writes
// the prose. Graceful: no model key → the data-derived line stands.

import type { ProjectedView } from '../domain/projection';
import { assembleDossier, dossierLine, dossierSignature, type DossierInput } from '../domain/dossier';
import type { DossierSynthesizer, DossierSynthesis } from './DossierSynthesizer';

export interface Dossier extends DossierInput {
  label: string;
  headline: string;             // the data-derived one-liner (stands without a model)
  whereItStands?: string;       // model narrative
  nextMove?: string;            // model next action
}

/** The narrative cache (mig 243) — read/write the model prose by (context, fact-signature). */
export interface DossierCache {
  get(contextId: string, signature: string): Promise<DossierSynthesis | null>;
  put(contextId: string, signature: string, s: DossierSynthesis): Promise<void>;
}

export interface BuildDossierDeps {
  label: string;
  project: () => Promise<ProjectedView>;
  synthesizer?: DossierSynthesizer | null;
  cache?: DossierCache | null;  // optional narrative cache — skip the model call when facts are unchanged
  contextId?: string;           // the cache key (with the fact signature)
}

export async function buildDossier(deps: BuildDossierDeps): Promise<Dossier> {
  const input = assembleDossier(await deps.project());
  const base: Dossier = { label: deps.label, ...input, headline: dossierLine(input) };
  // Only narrate a context we've actually READ — synthesizing "where it stands" from people alone would
  // invent an arc with no thread data. Structural-only dossiers show their people + the honest coverage note.
  if (deps.synthesizer && input.comprehended) {
    const sig = dossierSignature(input);
    // Cache HIT — facts unchanged since the last synthesis → reuse the prose, no model call.
    let s = deps.cache && deps.contextId ? await deps.cache.get(deps.contextId, sig).catch(() => null) : null;
    if (!s) {
      try {
        s = await deps.synthesizer.synthesize({ label: deps.label, people: input.people, money: input.money, deadlines: input.deadlines, summaries: input.summaries, documents: input.documents, mentions: input.mentions });
        if (s && deps.cache && deps.contextId) await deps.cache.put(deps.contextId, sig, s).catch(() => { /* cache write is best-effort */ });
      } catch { s = null; /* graceful — the data line stands */ }
    }
    if (s) { base.whereItStands = s.whereItStands; base.nextMove = s.nextMove; }
  }
  return base;
}
