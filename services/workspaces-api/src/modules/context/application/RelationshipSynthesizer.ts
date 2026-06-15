// 🔵 APPLICATION LAYER — P3/H the moat narrative seam: write ONE "where this relationship stands overall"
// sentence across all of a counterpart's threads. The per-thread summaries say what each conversation is;
// this says what the RELATIONSHIP is — the cross-thread picture in the owner's words. The real DeepSeek
// synthesizer is infrastructure; tests inject the fake; no key → the caller keeps the data-derived line.

export interface RelationshipSynthInput {
  counterpartName: string;
  role: string | null;
  summaries: string[];                 // the per-thread fresh summaries (already model-written)
  facts: string;                       // the deduped data line (money / deadlines / commitments)
  language?: string;
}

export interface RelationshipSynthesizer {
  synthesize(input: RelationshipSynthInput): Promise<string>;
}

/** Hermetic fake — returns a scripted synthesis (or echoes the inputs), zero network. */
export class FakeRelationshipSynthesizer implements RelationshipSynthesizer {
  constructor(private readonly fn: (i: RelationshipSynthInput) => string = (i) => `Synthesis of ${i.summaries.length} threads with ${i.counterpartName}`) {}
  async synthesize(i: RelationshipSynthInput): Promise<string> { return this.fn(i); }
}
