// 🔵 APPLICATION LAYER — P3: the comprehension PORT (the frontier seam) + the mapper that feeds the
// structural needs-you ranker. The real DeepSeek adapter is infrastructure; tests inject the fake.
//
// Privacy: the comprehender receives transient body TEXT (read under the §7.1 readonly re-consent) and
// returns STRUCTURED FACTS — the body is never warehoused, only the facts (+ their evidence) persist.

import type { ThreadComprehension } from '../domain/comprehension';
import type { SemanticAxes } from './ThreadIntent';

/** Who the comprehension is FOR — injected so the model orients around the owner ("you" = this person and
 *  their side) instead of guessing. `name`/`email` identify them; `aliases` are their other addresses. */
export interface ThreadOwner {
  name?: string;
  email: string;
  aliases?: string[];
  language?: string; // ISO 639-1 the owner reads in, when known; else the model answers in the thread's language
}

/** One thread distilled to the text the frontier tier reads — the FULL ATTRIBUTED conversation (every
 *  message tagged with its real sender), oriented around the `owner`. The caller decides how much. */
export interface ThreadText {
  subject: string;
  messages: Array<{ from: string; date?: string; text: string }>;
  languageHint?: string;
  owner?: ThreadOwner;
}

export interface Comprehender {
  comprehend(input: ThreadText): Promise<ThreadComprehension>;
}

/** Map the rich comprehension onto the axes the deterministic ranker (ThreadIntent.priorityOf) already
 *  consumes — so a comprehended thread ranks by what it's ABOUT, not just by recency. */
export function toSemanticAxes(c: ThreadComprehension): SemanticAxes {
  return {
    act: c.act,
    state: c.state,
    urgency: c.urgency,
    valence: c.state === 'blocked' ? 'tense' : undefined,
  };
}

/** Hermetic fake — returns scripted comprehensions in order (the last repeats). Lets the gate exercise
 *  the wiring, the zod validation, and the retry-on-invalid path with zero network + zero model cost. */
export class FakeComprehender implements Comprehender {
  private i = 0;
  constructor(private readonly scripted: ThreadComprehension[]) {}
  async comprehend(): Promise<ThreadComprehension> {
    const c = this.scripted[Math.min(this.i, this.scripted.length - 1)];
    this.i += 1;
    return c;
  }
}
