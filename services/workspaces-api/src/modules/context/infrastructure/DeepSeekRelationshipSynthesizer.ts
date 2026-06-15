// 🟡 INFRASTRUCTURE — P3/H the DeepSeek relationship synthesizer. A CHEAP pass (small budget — one
// sentence) that folds a counterpart's per-thread summaries + facts into ONE "where this relationship
// stands overall" line, in the owner's language, specific to this relationship (never a template). Forced
// tool-use + zod. No key → null (caller keeps the data-derived line). Runs only on multi-thread counterparts.

import { z } from 'zod';
import type { Logger } from 'winston';
import type { RelationshipSynthesizer, RelationshipSynthInput } from '../application/RelationshipSynthesizer';
import { deepseekToolCall, deepseekConfigFromEnv, type DeepSeekConfig } from './deepseek';

const SYNTH_SCHEMA = z.object({ summary: z.string().min(1) });
const SYNTH_TOOL_SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string', description: 'One specific sentence: where this relationship stands overall, across its threads.' } },
  required: ['summary'],
} as const;

const SYSTEM = `You synthesize ONE relationship across an owner's email threads. Given a counterpart, their role, and the per-thread summaries + facts, write a SINGLE specific sentence capturing where the relationship stands OVERALL — the throughline, not a list, not a generic template. Use the owner's language. Answer ONLY by calling record_relationship.`;

export class DeepSeekRelationshipSynthesizer implements RelationshipSynthesizer {
  constructor(private readonly cfg: DeepSeekConfig, private readonly logger?: Logger) {}

  static fromEnv(logger?: Logger): DeepSeekRelationshipSynthesizer | null {
    const cfg = deepseekConfigFromEnv(512); // one sentence — small budget
    return cfg ? new DeepSeekRelationshipSynthesizer(cfg, logger) : null;
  }

  async synthesize(input: RelationshipSynthInput): Promise<string> {
    const user = `Counterpart: ${input.counterpartName}${input.role ? ` (${input.role})` : ''}\nFacts: ${input.facts}\nThread summaries:\n${input.summaries.map((s, i) => `${i + 1}. ${s}`).join('\n')}${input.language ? `\n(answer in ${input.language})` : ''}`;
    const raw = await deepseekToolCall(this.cfg, { system: SYSTEM, toolName: 'record_relationship', toolSchema: SYNTH_TOOL_SCHEMA, userContent: user });
    return SYNTH_SCHEMA.parse(raw).summary;
  }
}
