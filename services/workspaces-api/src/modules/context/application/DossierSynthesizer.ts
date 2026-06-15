// 🔵 APPLICATION LAYER — P3/B+C the dossier narrative seam: write "what this engagement IS + where it
// stands + the next move" across a whole context's people, money, deadlines and running summaries. The
// real DeepSeek synthesizer is infrastructure; tests inject the fake; no key → the data line stands alone.

import type { DossierPerson } from '../domain/dossier';

export interface DossierSynthInput {
  label: string;
  people: DossierPerson[];
  money: string[];
  deadlines: string[];
  summaries: string[];
  documents: string[];
  mentions: string[];
}
export interface DossierSynthesis { whereItStands: string; nextMove: string }

export interface DossierSynthesizer {
  synthesize(input: DossierSynthInput): Promise<DossierSynthesis>;
}

/** Hermetic fake — scripted (or echoed) synthesis, zero network. */
export class FakeDossierSynthesizer implements DossierSynthesizer {
  constructor(private readonly fn: (i: DossierSynthInput) => DossierSynthesis = (i) => ({ whereItStands: `${i.label}: ${i.people.length} parties, ${i.summaries.length} updates.`, nextMove: 'Review.' })) {}
  async synthesize(i: DossierSynthInput): Promise<DossierSynthesis> { return this.fn(i); }
}
