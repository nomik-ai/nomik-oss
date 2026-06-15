// next-UX P1 (frame 05, D26) — the magic-input proposer. One line about the business → the
// best-fit squad from the LIVE catalog + the terms that matched (the rationale) + a draft first
// goal. DETERMINISTIC on purpose: a brand-new workspace has no LLM connector bound yet (the
// FLEET_DORMANT floor), so a server-LLM "propose" would fail the very first user — D26's "works
// with zero connections, better with one". Pure + unit-tested; no DOM, no network.

import type { FleetTemplate } from '@/features/templates/types'

// Curated domain-intent keywords for the KNOWN system squads (keyed by name). High-signal — the
// words a founder actually types map onto the team that does that work. Templates not in this map
// fall back to corpus scoring over their own tagline/summary, so a new catalog entry still ranks
// (just without the curated boost) — graceful, never brittle.
const INTENT: Record<string, string[]> = {
  Engineering: ['app', 'apps', 'software', 'saas', 'platform', 'product', 'build', 'building', 'ship', 'code', 'coding', 'engineer', 'engineering', 'developer', 'dev', 'technical', 'mvp', 'api', 'mobile', 'web', 'startup', 'feature', 'features'],
  Growth: ['marketing', 'growth', 'content', 'seo', 'email', 'emails', 'newsletter', 'funnel', 'leads', 'lead', 'brand', 'branding', 'social', 'campaign', 'campaigns', 'audience', 'acquisition', 'ads', 'advertising', 'traffic', 'conversion'],
  Support: ['support', 'customer', 'customers', 'help', 'helpdesk', 'ticket', 'tickets', 'success', 'docs', 'documentation', 'service', 'onboarding', 'churn', 'feedback', 'community'],
  Operations: ['operations', 'ops', 'finance', 'financial', 'bookkeeping', 'accounting', 'invoice', 'invoices', 'invoicing', 'admin', 'administrative', 'legal', 'compliance', 'payroll', 'logistics', 'back-office', 'backoffice', 'spreadsheet', 'process', 'vendor', 'vendors'],
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'for', 'to', 'of', 'in', 'on', 'with', 'we', 'i', 'our', 'my',
  'is', 'are', 'be', 'do', 'help', 'need', 'want', 'run', 'running', 'business', 'company', 'team',
  'that', 'this', 'it', 'me', 'us', 'you', 'who', 'what', 'some', 'any', 'all', 'get', 'make', 'have',
])

/** Tokenize free text → lowercase word set, punctuation stripped, stopwords + ≤2-char noise dropped. */
export function tokenize(text: string): Set<string> {
  return new Set(
    text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  )
}

export interface TemplateProposal {
  template: FleetTemplate
  /** The terms from the description that drove the match — shown as the rationale. */
  matched: string[]
  /** 'strong' when curated intent matched; 'weak' when only the corpus did. */
  confidence: 'strong' | 'weak'
}

/** Rank the AVAILABLE squad templates against the description; return the best, or null when nothing
 *  matches (the caller keeps the grid + its default, never a forced wrong pick). A template's corpus
 *  is its tagline + summary; intent keywords (known squads) score 3×, corpus hits 1×. Blank/empty
 *  templates can still win on intent but never on corpus alone, so "start blank" is never auto-picked. */
export function proposeTemplate(description: string, templates: FleetTemplate[], hintTokens: readonly string[] = []): TemplateProposal | null {
  const tokens = tokenize(description)
  // Enrichment hints (from the owner's email domain — e.g. 'saas','engineering') join the user's words,
  // so the squad can be proposed from the domain alone (empty description) or sharpened alongside it.
  for (const h of hintTokens) { const t = h.toLowerCase(); if (t.length > 2) tokens.add(t) }
  if (tokens.size === 0) return null

  let best: { proposal: TemplateProposal; score: number } | null = null
  for (const t of templates) {
    if (!t.available || t.spec.agents.length === 0) continue // never auto-propose "start blank"
    const intent = INTENT[t.name] ?? []
    const corpus = tokenize(`${t.tagline} ${t.spec.summary ?? ''}`)
    const matched = new Set<string>()
    let score = 0
    for (const tok of tokens) {
      if (intent.includes(tok)) { score += 3; matched.add(tok) }
      else if (corpus.has(tok)) { score += 1; matched.add(tok) }
    }
    if (score === 0) continue
    const confidence: TemplateProposal['confidence'] = [...matched].some((m) => intent.includes(m)) ? 'strong' : 'weak'
    if (!best || score > best.score) {
      best = { proposal: { template: t, matched: [...matched], confidence }, score }
    }
  }
  return best?.proposal ?? null
}

/** A draft first goal from the description + the proposed squad — the wizard's goal step pre-fills
 *  this so step 4 is never a blank box (the template tagline is the fallback; here we echo the
 *  user's own words back so the seeded goal reads as theirs). */
export function draftGoalFromDescription(description: string): string {
  const d = description.trim().replace(/[.!?]+$/, '')
  if (!d) return ''
  return `Help me ${d.replace(/^(help me|i want to|i need to|we want to|we need to)\s+/i, '').toLowerCase()}.`
}
