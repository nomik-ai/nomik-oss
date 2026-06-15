// 🟢 DOMAIN LAYER — P3/B+C the engagement DOSSIER: a group's inside, not a member list. PURE — it folds a
// context's projected graph (entities + their accumulated facts, already clamped by project()) into the
// structured "what this is" assembly: the people WITH their roles, the open money, the deadlines, the
// commitments, the running summaries (incl. the document-sourced facts, whose values carry "· from <file>").
// The model writes the "where it stands + next move" narrative on top (DossierSynthesizer); this is the
// deterministic skeleton it fills. No I/O, no model.

import type { ProjectedView } from './projection';

export interface DossierPerson { name: string; role?: string }
export interface DossierInput {
  people: DossierPerson[];     // the context's members, named, with their relation role
  money: string[];             // open_amount facts (incl. invoice-PDF sourced — "MUR 45,000 · from INV.pdf")
  deadlines: string[];
  commitments: string[];
  summaries: string[];         // relationship_summary + thread_summary — the running understanding
  documents: string[];         // `document` edge descriptors ("INV-1042.pdf · invoice"; sensitive → "id (held)")
  mentions: string[];          // third parties named in the threads but not direct emailers ("Ravi (plombier)")
  /** Coverage: TRUE once the engine has READ this engagement closely (any comprehension-derived fact —
   *  summary/money/deadline/commitment/mention/document). FALSE = structural only (people known from the
   *  mail graph, threads not yet comprehended). Distinguishes "nothing owed" from "not yet read" — and the
   *  model narrative is only written when this is true (no inventing an arc with no thread data). */
  comprehended: boolean;
}

/** Fold a context's projected view into the dossier assembly. Names come from the `display_name` edge,
 *  roles from `relation_role`; the fact predicates accumulate (deduped). Pure + deterministic. */
export function assembleDossier(p: ProjectedView): DossierInput {
  const nameOf = new Map<string, string>();
  const roleOf = new Map<string, string>();
  const money: string[] = [], deadlines: string[] = [], commitments: string[] = [], summaries: string[] = [], documents: string[] = [], mentions: string[] = [];
  for (const e of p.edges) {
    const v = e.value ?? '';
    switch (e.predicate) {
      case 'display_name': if (v) nameOf.set(e.subject, v); break;
      case 'relation_role': if (v) roleOf.set(e.subject, v); break;
      case 'open_amount': if (v) money.push(v); break;
      case 'deadline': if (v) deadlines.push(v); break;
      case 'commitment': if (v) commitments.push(v); break;
      case 'relationship_summary': case 'thread_summary': if (v) summaries.push(v); break;
      case 'document': if (v) documents.push(v); break;
      case 'mentions': if (v) mentions.push(v); break;
      default: break;
    }
  }
  const people: DossierPerson[] = p.entities
    .map((en) => ({ name: nameOf.get(en.recordId) || '', role: roleOf.get(en.recordId) }))
    .filter((x) => x.name)
    .slice(0, 24);
  // Mentions of someone who's already a named member are redundant — keep only true third parties.
  const memberNames = new Set([...nameOf.values()].map((n) => n.toLowerCase()));
  const uniq = (a: string[]): string[] => [...new Set(a)];
  const mentionsOut = uniq(mentions).filter((m) => !memberNames.has(m.replace(/\s*\(.*\)\s*$/, '').toLowerCase()));
  // Read closely? — any comprehension-derived fact means the threads were actually read (not just the
  // people discovered structurally). `relation_role` alone is structural (it's derived, not read).
  const comprehended = !!(summaries.length || money.length || deadlines.length || commitments.length || mentionsOut.length || documents.length);
  return { people, money: uniq(money), deadlines: uniq(deadlines), commitments: uniq(commitments), summaries: uniq(summaries), documents: uniq(documents), mentions: mentionsOut, comprehended };
}

/** A stable signature of the assembled facts — the narrative cache key (mig 243). It changes iff the
 *  people / money / deadlines / commitments / summaries / documents change, so a cached "where it stands +
 *  next move" auto-invalidates the moment the engagement moves. Order-independent + pure (FNV-1a, no deps). */
export function dossierSignature(d: DossierInput): string {
  const norm = [
    d.people.map((p) => `${p.name}|${p.role ?? ''}`).sort(),
    [...d.money].sort(), [...d.deadlines].sort(), [...d.commitments].sort(),
    [...d.summaries].sort(), [...d.documents].sort(), [...d.mentions].sort(),
  ].map((a) => a.join('¦')).join('‖');
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) { h ^= norm.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** A DATA-derived one-line dossier headline (counts + the money — facts, never a template). The model's
 *  synthesis is the prose; this is the honest skeleton that stands even with no model key. */
export function dossierLine(d: DossierInput): string {
  const parts = [`${d.people.length} ${d.people.length === 1 ? 'party' : 'parties'}`];
  if (d.money.length) parts.push(d.money.length === 1 ? d.money[0] : `${d.money.length} open amounts`);
  if (d.deadlines.length) parts.push(`${d.deadlines.length} deadline${d.deadlines.length === 1 ? '' : 's'}`);
  if (d.documents.length) parts.push(`${d.documents.length} document${d.documents.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
