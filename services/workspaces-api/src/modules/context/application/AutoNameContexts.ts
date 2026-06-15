// 🔵 APPLICATION LAYER — P3 self-naming, shared by the SWEEP (auto, on born contexts) and the manual
// "✨ Name my contexts" button. Gives each proposed context its real-life-topic NAME plus a one-sentence
// "what it is + who's who" description, in the person's own words — then persists BOTH (label + the
// description into discovery.summary, which the cards render). Graceful: no namer → 0 (the deterministic
// labels stay; honest emptiness). Cached by construction: `onlyUnnamed` names only contexts without a
// summary, so the sweep's steady-state cost is just the newly-born few.

import type { ContextRepository } from '../domain/ContextRepository';
import type { ContextPerson } from '../domain/types';
import { nameContexts, type ContextNamer, type Namable } from './ContextNamer';
import { domainLabel, PERSONAL_PROVIDERS } from '../domain/mail';

/** The namer's input drawn from the discovered inside — people WITH their org (so the description names
 *  who's who), the distinct organizations, and the topic words. The richer the input, the more the name
 *  reads like the person's real life rather than a domain slug. */
export function namablePayload(discovery: Record<string, unknown>): Pick<Namable, 'members' | 'orgs' | 'topics' | 'people'> {
  const people = (discovery as { people?: ContextPerson[] })?.people;
  const topics = ((discovery as { signature?: { topics?: string[] } })?.signature?.topics) ?? [];
  const orgLabel = (d?: string): string | undefined => (d && !PERSONAL_PROVIDERS.has(d) ? domainLabel(d) : undefined);
  if (Array.isArray(people) && people.length) {
    return {
      members: people.map((p) => p.name).filter(Boolean),
      orgs: [...new Set(people.map((p) => orgLabel(p.domain)).filter(Boolean) as string[])],
      topics,
      people: people.map((p) => ({ name: p.name, org: orgLabel(p.domain) })),
    };
  }
  const members = (discovery as { members?: unknown })?.members;
  return { members: Array.isArray(members) ? (members as string[]) : [], topics };
}

/** Name the PROPOSED contexts and persist {label, discovery.summary}. `onlyUnnamed` (the sweep) skips
 *  the ones already described; the button passes false to re-name all. Returns how many were (re)named. */
export async function autoNameContexts(
  repo: Pick<ContextRepository, 'listContexts' | 'updateContext'>,
  namer: ContextNamer | null,
  opts: { onlyUnnamed?: boolean; concurrency?: number } = {},
): Promise<number> {
  if (!namer) return 0;
  const contexts = await repo.listContexts({ includeArchived: false });
  const targets = contexts.filter((c) =>
    c.status === 'proposed' && (!opts.onlyUnnamed || !(c.discovery as { summary?: unknown })?.summary));
  if (targets.length === 0) return 0;
  const namables: Namable[] = targets.map((c) => ({ id: c.id, kind: c.kind, currentLabel: c.label, ...namablePayload(c.discovery) }));
  const names = await nameContexts(namer, namables, { concurrency: opts.concurrency });
  const byId = new Map(targets.map((c) => [c.id, c]));
  let renamed = 0;
  for (const [id, n] of names) {
    const cur = byId.get(id);
    // Persist BOTH the real name and the who's-who sentence the card renders.
    try { await repo.updateContext(id, { label: n.name, discovery: { ...(cur?.discovery ?? {}), summary: n.description } }); renamed += 1; }
    catch { /* label clash / gone — keep the deterministic label */ }
  }
  return renamed;
}
