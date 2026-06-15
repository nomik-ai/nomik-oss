// 🟡 INFRASTRUCTURE — P3: the frontier comprehender over DeepSeek's ANTHROPIC-compatible endpoint
// (https://api.deepseek.com/anthropic, model deepseek-v4-flash). Structured output via FORCED tool-use
// (the SOTA "constrained generation" path): the model can only answer by calling one tool whose
// input_schema is our schema — then zod validates, with one retry on a malformed reply. The system
// prompt is prompt-CACHED (cache_control) so the repeated instruction prefix is cheap across the batch.
//
// Reads NOMIK_ORACLE_DEEPSEEK_{KEY,BASE_URL,MODEL}; without a key it is unavailable and the caller
// falls back to structural-only (honest emptiness, never a faked comprehension).

import type { Logger } from 'winston';
import { ThreadComprehensionSchema, COMPREHENSION_TOOL_SCHEMA, type ThreadComprehension } from '../domain/comprehension';
import type { Comprehender, ThreadText } from '../application/Comprehender';
import { deepseekToolCall, deepseekConfigFromEnv, type DeepSeekConfig } from './deepseek';

/** The owner-oriented system prompt — built per owner so the model knows whose side "you" is. The owner
 *  identity is injected (name/email/aliases) so a same-household participant is read as own-side, never the
 *  counterpart. Static instruction otherwise (prompt-cached across the owner's batch). */
function systemFor(owner?: ThreadText['owner']): string {
  const who = owner
    ? `${owner.name ? `${owner.name} <${owner.email}>` : owner.email}${owner.aliases?.length ? ` (also writes from ${owner.aliases.join(', ')})` : ''}`
    : 'the mailbox owner';
  const lang = owner?.language ? `Answer in ${owner.language}.` : "Answer in the owner's language (default to the thread's language).";
  return `You are the comprehension engine for ${who}. You read a full email conversation — every message attributed to its real sender — and return a structured understanding that lets them grasp at a glance WHO IS WHO and what is going on.

Orient around the owner: "you" = ${owner?.name ?? 'the owner'} and their side (their own addresses + same-household members such as a spouse). The counterpart is the principal OTHER party — NEVER the owner or their household.

Identify EVERY participant and their role relative to the owner, in your own words (landlord, tenant, contractor, client, syndic, your spouse, family…), with a side: "you" | "counterparty" | "third_party". Include people named ONLY inside a message body or a forwarded notice (a contractor, a plumber, a syndic, a forwarded sender) — not just the senders. Extract only what changes the picture: the matter beneath the subject, a fresh one-sentence summary, where it stands, whose move is next, money (and which way it flows — owed_to_you vs owed_by_you), deadlines, the commitments each side made, open questions, and a suggested next action. CITE the message each fact came from (sender or date) in evidence[]. Be precise and CONSERVATIVE: if a fact is not present, use null or an empty list — never invent; lower confidence when unsure. You read whatever language the thread is in. ${lang} Answer ONLY by calling the record_comprehension tool.`;
}

export class DeepSeekComprehender implements Comprehender {
  constructor(private readonly cfg: DeepSeekConfig, private readonly logger?: Logger) {}

  /** Build from env; returns null when no key is configured (caller stays structural-only). */
  static fromEnv(logger?: Logger): DeepSeekComprehender | null {
    const cfg = deepseekConfigFromEnv(3072); // room for thinking-mode reasoning + the richer structured output
    return cfg ? new DeepSeekComprehender(cfg, logger) : null;
  }

  async comprehend(input: ThreadText): Promise<ThreadComprehension> {
    const system = systemFor(input.owner);
    const user = this.renderThread(input);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await deepseekToolCall(this.cfg, { system, toolName: 'record_comprehension', toolSchema: COMPREHENSION_TOOL_SCHEMA, userContent: user });
        return ThreadComprehensionSchema.parse(raw);
      } catch (e) {
        lastErr = e;
        this.logger?.warn?.('context.comprehend.retry', { attempt, error: (e as Error)?.message });
      }
    }
    throw new Error(`comprehension failed: ${(lastErr as Error)?.message ?? lastErr}`);
  }

  /** The thread as the model reads it — subject + the attributed messages (each tagged with its real
   *  sender), oldest-first. A single newest-message blob already carries the whole quoted history. */
  private renderThread(input: ThreadText): string {
    const head = `Subject: ${input.subject || '(none)'}${input.languageHint ? `\n(language hint: ${input.languageHint})` : ''}`;
    const body = input.messages
      .map((m) => `--- from ${m.from}${m.date ? ` · ${m.date}` : ''} ---\n${m.text}`)
      .join('\n\n');
    return `${head}\n\n${body}`;
  }
}
