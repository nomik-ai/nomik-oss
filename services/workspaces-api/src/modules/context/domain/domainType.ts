// 🟢 DOMAIN LAYER — the single TYPING AUTHORITY for a domain, as a confidence-scored verdict over
// language-independent evidence. This is the structural end of "replace match-a-word with score-evidence":
// every typing decision (bank · health · legal · school · government · saas · consumer) is a verdict with a
// confidence and a source — TLD/pattern evidence is strong; a language-bound WORD match is the weakest,
// cold-start-only input, superseded the moment the model or the owner types the domain (DomainTypeStore).

export type DomainType = 'bank' | 'health' | 'legal' | 'school' | 'government' | 'saas' | 'consumer' | 'unknown';
export type TypeSource = 'tld' | 'pattern' | 'word' | 'model' | 'owner';
export interface DomainVerdict { type: DomainType; confidence: number; source: TypeSource; }

export interface DomainSignals {
  academic?: boolean;        // TLD convention (.edu · ac.uk …) — strong, language-independent
  government?: boolean;      // TLD convention (.gov · gouv.fr …) — strong
  consumerProvider?: boolean;// a known consumer mail domain — strong (domain data, not a word)
  saasBehaviour?: boolean;   // recurring identical charge + automated — strong behavioural pattern
  bankWord?: boolean;        // ⚠ WEAK cold-start: a language-bound vocabulary hit (BANK_RE) — lowest authority
  healthLegalWord?: boolean; // ⚠ WEAK cold-start: a language-bound vocabulary hit (HEALTH_LEGAL_RE)
}

/** Type a domain from its signals — strongest evidence wins; a word match is only a low-confidence last
 *  resort. Bank/health CANNOT be proven by TLD/headers, so absent a registry they ride either the model
 *  (high confidence, stored) or the cold-start word (low confidence, supersedable). */
export function typeFromSignals(s: DomainSignals): DomainVerdict {
  if (s.academic) return { type: 'school', confidence: 0.9, source: 'tld' };
  if (s.government) return { type: 'government', confidence: 0.9, source: 'tld' };
  if (s.consumerProvider) return { type: 'consumer', confidence: 0.85, source: 'tld' };
  if (s.saasBehaviour) return { type: 'saas', confidence: 0.7, source: 'pattern' };
  if (s.bankWord) return { type: 'bank', confidence: 0.4, source: 'word' };
  if (s.healthLegalWord) return { type: 'health', confidence: 0.4, source: 'word' };
  return { type: 'unknown', confidence: 0, source: 'pattern' };
}

/** The sensitivity tier a domain TYPE implies (§10.4-a): a bank → financial, health/legal → owner-only. */
export function sensitivityForType(t: DomainType): 'normal' | 'financial' | 'personal' | 'sensitive' {
  if (t === 'bank') return 'financial';
  if (t === 'health' || t === 'legal') return 'sensitive';
  return 'normal';
}

/** Pick the more authoritative of two verdicts: a confirmed/model/owner verdict beats word/pattern; ties
 *  break on confidence. Used by the resolver to layer store verdicts over the structural default. */
export function strongerVerdict(a: DomainVerdict, b: DomainVerdict): DomainVerdict {
  const rank: Record<TypeSource, number> = { owner: 5, model: 4, tld: 3, pattern: 2, word: 1 };
  if (b.type === 'unknown') return a;
  if (a.type === 'unknown') return b;
  if (rank[b.source] !== rank[a.source]) return rank[b.source] > rank[a.source] ? b : a;
  return b.confidence > a.confidence ? b : a;
}
