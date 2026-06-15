// 🟠 INFRASTRUCTURE LAYER — the model tie-breaker for domain typing. Asks DeepSeek "what kind of
// organization is this domain?" once per unknown domain (the result is cached in DomainTypeStore, reused
// across all its mail). Forced tool-use + a closed enum → a structured verdict, never a free string. No
// key → fromEnv() returns null and the caller stays on the structural/word signals (graceful degrade).

import type { Logger } from 'winston';
import { deepseekToolCall, deepseekConfigFromEnv, type DeepSeekConfig } from './deepseek';
import type { DomainType } from '../domain/domainType';
import type { DomainTyper } from '../application/TypeDomains';

const TYPES: DomainType[] = ['bank', 'health', 'legal', 'school', 'government', 'saas', 'consumer', 'unknown'];

const SYSTEM = 'You type an email DOMAIN by what kind of organization it is, in ANY language. '
  + 'Use the domain name and the sample subjects. Answer ONLY by calling record_domain_type. '
  + 'bank = a bank / payment / financial institution; health = clinic/hospital/medical/pharmacy/insurance-health; '
  + 'legal = law firm / notary / legal service; school = school/university/education; government = public sector; '
  + 'saas = a software / online tool / subscription service; consumer = a personal email provider; '
  + 'unknown = an ordinary company or you cannot tell. Set confidence 0..1. Never guess bank/health/legal without clear evidence.';

const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: TYPES, description: 'the organization kind' },
    confidence: { type: 'number', description: '0..1 — how sure you are' },
  },
  required: ['type', 'confidence'],
};

export class DeepSeekDomainTyper implements DomainTyper {
  constructor(private readonly cfg: DeepSeekConfig, private readonly logger?: Logger) {}

  static fromEnv(logger?: Logger): DeepSeekDomainTyper | null {
    const cfg = deepseekConfigFromEnv(256);
    return cfg ? new DeepSeekDomainTyper(cfg, logger) : null;
  }

  async type(input: { domain: string; samples: string[] }): Promise<{ type: DomainType; confidence: number } | null> {
    const user = `Domain: ${input.domain}\nSample subjects:\n${input.samples.slice(0, 6).map((s) => '- ' + s).join('\n') || '(none)'}`;
    try {
      const raw = await deepseekToolCall(this.cfg, { system: SYSTEM, toolName: 'record_domain_type', toolSchema: TOOL_SCHEMA, userContent: user }) as { type?: string; confidence?: number };
      if (!raw || typeof raw.type !== 'string' || !(TYPES as string[]).includes(raw.type)) return null;
      const confidence = Math.max(0, Math.min(1, Number(raw.confidence) || 0.6));
      return { type: raw.type as DomainType, confidence };
    } catch (e) {
      this.logger?.warn?.('context.domain_typer.failed', { domain: input.domain, error: (e as Error)?.message });
      return null;
    }
  }
}
