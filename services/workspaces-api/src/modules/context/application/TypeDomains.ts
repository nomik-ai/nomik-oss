// 🔵 APPLICATION LAYER — model-typed-per-domain population (the bank/health/saas dictionary-killer). For a
// sweep's domains: resolve store-first/structural, then ask the model ONCE for each still-unknown domain and
// CACHE a proposed verdict — reused across every future mail that domain sends. No dictionary grows; an
// unseen language is typed by the model the first time it appears. Port-injected (typer + store) → hermetic.

import { PERSONAL_PROVIDERS, isBankDomain, isSensitiveDomain } from '../domain/mail';
import { isAcademicDomain, isGovernmentDomain } from '../domain/senderSignals';
import type { DomainSignals, DomainType, DomainVerdict } from '../domain/domainType';
import { resolveDomainTypes, type DomainTypeStore } from './ResolveDomainType';

/** The structural signals for a domain — all derivable from the domain/email, no model. */
export function domainSignalsFor(domain: string): DomainSignals {
  const d = (domain || '').toLowerCase();
  return {
    academic: isAcademicDomain(d), government: isGovernmentDomain(d), consumerProvider: PERSONAL_PROVIDERS.has(d),
    bankWord: isBankDomain('x@' + d), healthLegalWord: isSensitiveDomain('x@' + d),
  };
}

/** The model tie-breaker: type an unknown domain from its name + a few sample subjects, in any language. */
export interface DomainTyper { type(input: { domain: string; samples: string[] }): Promise<{ type: DomainType; confidence: number } | null>; }

export class FakeDomainTyper implements DomainTyper {
  constructor(private readonly verdicts: Record<string, { type: DomainType; confidence: number }>) {}
  async type(input: { domain: string }): Promise<{ type: DomainType; confidence: number } | null> {
    return this.verdicts[input.domain.toLowerCase()] ?? null;
  }
}

export async function typeDomains(args: {
  store: DomainTypeStore;
  typer: DomainTyper | null;
  inputs: ReadonlyArray<{ domain: string; samples?: string[] }>;
  maxModelCalls?: number;
}): Promise<Map<string, DomainVerdict>> {
  const { store, typer, inputs, maxModelCalls = 12 } = args;
  const withSignals = inputs.map((i) => ({ domain: i.domain, signals: domainSignalsFor(i.domain), samples: i.samples ?? [] }));
  const resolved = await resolveDomainTypes(store, withSignals);
  if (!typer) return resolved;

  // Ask the model ONLY for the domains the structural pass + cache couldn't type — bounded, then cached.
  const unknown = withSignals.filter((i) => resolved.get(i.domain.toLowerCase())?.type === 'unknown').slice(0, Math.max(0, maxModelCalls));
  for (const u of unknown) {
    let v: { type: DomainType; confidence: number } | null = null;
    try { v = await typer.type({ domain: u.domain, samples: u.samples }); } catch { v = null; }
    if (v && v.type !== 'unknown') {
      const verdict: DomainVerdict = { type: v.type, confidence: v.confidence, source: 'model' };
      await store.upsert(u.domain, verdict);
      resolved.set(u.domain.toLowerCase(), verdict);
    }
  }
  return resolved;
}
