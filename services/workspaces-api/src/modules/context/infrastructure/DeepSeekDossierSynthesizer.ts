// 🟡 INFRASTRUCTURE — P3/B+C the DeepSeek dossier synthesizer. Reads a context's assembled inside (people
// with roles, money, deadlines, running summaries) and writes ONE "where it stands" paragraph + the next
// move — specific to this engagement, in the owner's words, never a template. Forced tool-use + zod; no key
// → null (the caller keeps the data-derived line). Runs on demand for the few contexts the owner opens.

import { z } from 'zod';
import type { Logger } from 'winston';
import type { DossierSynthesizer, DossierSynthInput, DossierSynthesis } from '../application/DossierSynthesizer';
import { deepseekToolCall, deepseekConfigFromEnv, type DeepSeekConfig } from './deepseek';

const SCHEMA = z.object({ whereItStands: z.string().min(1), nextMove: z.string().min(1) });
const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    whereItStands: { type: 'string', description: 'One short paragraph: what this engagement is and where it stands right now — specific, not generic.' },
    nextMove: { type: 'string', description: 'The single most useful next move for the owner.' },
  },
  required: ['whereItStands', 'nextMove'],
} as const;

const SYSTEM = `You write a DOSSIER for one engagement in someone's working life — a real project/relationship spanning several people, threads, money, deadlines and documents. Given the people (with their roles), the open money, the deadlines, the key documents (invoices/contracts/statements), and the running thread summaries, write: (1) whereItStands — one short, specific paragraph on what this IS and where it stands now (the arc, the open items, whose move); (2) nextMove — the single most useful next action for the owner. Use the owner's words; never a generic template. Answer ONLY by calling record_dossier.`;

export class DeepSeekDossierSynthesizer implements DossierSynthesizer {
  constructor(private readonly cfg: DeepSeekConfig, private readonly logger?: Logger) {}

  static fromEnv(logger?: Logger): DeepSeekDossierSynthesizer | null {
    const cfg = deepseekConfigFromEnv(1024);
    return cfg ? new DeepSeekDossierSynthesizer(cfg, logger) : null;
  }

  async synthesize(input: DossierSynthInput): Promise<DossierSynthesis> {
    const user = `Engagement: ${input.label}\nPeople: ${input.people.map((p) => `${p.name}${p.role ? ` (${p.role})` : ''}`).join(', ') || '(none)'}\nMoney: ${input.money.join('; ') || '(none)'}\nDeadlines: ${input.deadlines.join('; ') || '(none)'}\nDocuments: ${input.documents.join('; ') || '(none)'}\nAlso involved: ${input.mentions.join('; ') || '(none)'}\nSummaries:\n${input.summaries.map((s, i) => `${i + 1}. ${s}`).join('\n') || '(none)'}`;
    return SCHEMA.parse(await deepseekToolCall(this.cfg, { system: SYSTEM, toolName: 'record_dossier', toolSchema: TOOL_SCHEMA, userContent: user }));
  }
}
