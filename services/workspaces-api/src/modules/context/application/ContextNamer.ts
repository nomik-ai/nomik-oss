// 🔵 APPLICATION LAYER — P3 self-naming: the port + the batch namer over the discovered contexts (the
// few — post-collapse, the hinge). Concurrency-capped, graceful: a name that fails KEEPS the deterministic
// label (honest emptiness, never a broken name). Port-injected so it is hermetic.

import type { ContextName } from '../domain/contextName';

export interface NameInput {
  kind: string;
  currentLabel: string;
  members: string[];
  /** The org domains in the matter (e.g. glf-avocats.com, berger-avocats.com) — the model reads each
   *  domain's ROLE (lawyer / agency / investor / bank) so the description can say who's on whose side. */
  orgs?: string[];
  /** The cluster's distinctive subject terms — the topic, in the person's own words. */
  topics?: string[];
  /** Each resolved participant with their org domain — so the description can name the players. */
  people?: { name: string; org?: string }[];
}
export interface Namable extends NameInput { id: string }
export interface ContextNamer { name(input: NameInput): Promise<ContextName> }

export async function nameContexts(namer: ContextNamer, items: Namable[], opts: { concurrency?: number } = {}): Promise<Map<string, ContextName>> {
  const out = new Map<string, ContextName>();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      const it = items[i];
      try { out.set(it.id, await namer.name({ kind: it.kind, currentLabel: it.currentLabel, members: it.members, orgs: it.orgs, topics: it.topics, people: it.people })); }
      catch { /* keep the deterministic label for this one */ }
    }
  };
  const lanes = Math.max(1, Math.min(opts.concurrency ?? 4, items.length));
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  return out;
}

export class FakeContextNamer implements ContextNamer {
  constructor(private readonly fn: (i: NameInput) => ContextName) {}
  async name(i: NameInput): Promise<ContextName> { return this.fn(i); }
}
