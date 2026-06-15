// 🔵 APPLICATION LAYER — P3/G the refute seam. A verifier re-checks a comprehension's high-stakes claims
// (money / deadlines / commitments) against the thread text and returns, per claim (in claimsOf order),
// whether the text supports it. The real DeepSeek refuter is infrastructure; tests inject the fake.

import type { ThreadText } from './Comprehender';
import type { FactClaim } from '../domain/verification';

export interface Verifier {
  /** Return one boolean per claim (in the given order): true = supported by the thread, false = refuted. */
  verify(input: { thread: ThreadText; claims: FactClaim[] }): Promise<boolean[]>;
}

/** Hermetic fake — replays scripted verdict arrays in order (the last repeats). Lets the gate exercise the
 *  prune + the wiring with zero network. */
export class FakeVerifier implements Verifier {
  private i = 0;
  constructor(private readonly scripted: boolean[][]) {}
  async verify(): Promise<boolean[]> {
    const v = this.scripted[Math.min(this.i, this.scripted.length - 1)] ?? [];
    this.i += 1;
    return v;
  }
}
