// 🟡 INFRASTRUCTURE — P3/G the DeepSeek refuter. A CHEAP second pass (small token budget — it answers a
// yes/no list, not prose) that fact-checks the comprehension's high-stakes claims against the thread text.
// This is the cost-tier of the frontier routing: the comprehender gets the big reasoning budget, the
// refuter a small one; both run only on the distilled few. No key → null (caller skips verification).

import type { Logger } from 'winston';
import { VerificationSchema, VERIFICATION_TOOL_SCHEMA, supportedFlags, type FactClaim } from '../domain/verification';
import type { Verifier } from '../application/Verifier';
import type { ThreadText } from '../application/Comprehender';
import { deepseekToolCall, deepseekConfigFromEnv, type DeepSeekConfig } from './deepseek';

const SYSTEM = `You are a strict fact-checker. You are given an email thread and a numbered list of CLAIMS that were extracted from it. For EACH claim, decide whether the thread text CLEARLY supports it. Mark supported=false if the amount, date, or commitment is absent, only vaguely implied, or appears invented — when in doubt, refute. Judge only against the text shown; do not use outside knowledge. Answer ONLY by calling the record_verification tool, one verdict per claim, in order.`;

export class DeepSeekVerifier implements Verifier {
  constructor(private readonly cfg: DeepSeekConfig, private readonly logger?: Logger) {}

  /** Build from env; null when no key (caller skips the refute pass — the unverified facts still surface). */
  static fromEnv(logger?: Logger): DeepSeekVerifier | null {
    const cfg = deepseekConfigFromEnv(1024); // cheap: a yes/no list, not reasoning prose
    return cfg ? new DeepSeekVerifier(cfg, logger) : null;
  }

  async verify(input: { thread: ThreadText; claims: FactClaim[] }): Promise<boolean[]> {
    if (input.claims.length === 0) return [];
    const body = input.thread.messages.map((m) => `--- from ${m.from}${m.date ? ` · ${m.date}` : ''} ---\n${m.text}`).join('\n\n');
    const claims = input.claims.map((c, i) => `[${i}] (${c.kind}) ${c.text}`).join('\n');
    const user = `THREAD:\n${body}\n\nCLAIMS to verify:\n${claims}`;
    try {
      const raw = await deepseekToolCall(this.cfg, { system: SYSTEM, toolName: 'record_verification', toolSchema: VERIFICATION_TOOL_SCHEMA, userContent: user });
      return supportedFlags(input.claims.length, VerificationSchema.parse(raw));
    } catch (e) {
      this.logger?.warn?.('context.verify.failed', { error: (e as Error)?.message });
      return input.claims.map(() => true); // fail-OPEN: a flaky refuter never silently drops real facts
    }
  }
}
