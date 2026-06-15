// 🔵 APPLICATION LAYER — P3: comprehend the DISTILLED set (the hinge — never thousands of messages,
// only the dozens of threads worth a frontier read). Fan out under a concurrency cap; a thread that
// fails to comprehend is dropped to structural-only, never blocking the rest. The output is keyed by
// threadId so it drops straight into classifyThreadIntents({ semantics }) — comprehension ranks the
// needs-you list by what each thread is ABOUT, not just by recency.

import type { Comprehender, ThreadText } from './Comprehender';
import { toSemanticAxes } from './Comprehender';
import type { ThreadComprehension } from '../domain/comprehension';
import type { SemanticAxes } from './ThreadIntent';

export interface ComprehendedThread {
  threadId: string;
  comprehension: ThreadComprehension;
  axes: SemanticAxes;
}

export async function comprehendThreads(
  comprehender: Comprehender,
  threads: Array<{ threadId: string } & ThreadText>,
  opts: { concurrency?: number } = {},
): Promise<ComprehendedThread[]> {
  const out: ComprehendedThread[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= threads.length) return;
      const t = threads[i];
      try {
        const comprehension = await comprehender.comprehend(t);
        out.push({ threadId: t.threadId, comprehension, axes: toSemanticAxes(comprehension) });
      } catch { /* structural-only for this thread — never block the batch */ }
    }
  };
  const lanes = Math.max(1, Math.min(opts.concurrency ?? 4, threads.length));
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  return out;
}

/** Shape the comprehensions for classifyThreadIntents({ semantics }) — the ranker reads act/state/urgency. */
export function semanticsByThread(comprehended: ComprehendedThread[]): Record<string, SemanticAxes> {
  return Object.fromEntries(comprehended.map((c) => [c.threadId, c.axes]));
}
