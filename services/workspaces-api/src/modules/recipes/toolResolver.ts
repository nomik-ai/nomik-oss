// 🟡 INFRASTRUCTURE — seed-time tool resolver.
//
// The CSV "Tools needed" column is free-text marketing copy ("Stripe, QuickBooks,
// Gmail", "Qonto or Revolut or Plaid", "your CRM", "Twilio SMS"). At seed time we
// resolve each token, ONCE, against the connector taxonomy so the recipe row
// carries machine-usable requirements:
//   - connectorKinds  — tokens that map to a real ConnectorKind (the hard set)
//   - capabilities    — tokens that map only to a capability (soft hint, e.g. "SMS")
//   - unresolvedTools — tokens with no connector at all (a hard "not supported")
//
// DRY: the kind/alias/capability knowledge lives in modules/connectors; we reuse
// resolveConnectorKind + the capability taxonomy here rather than duplicating it.

import { CONNECTOR_KINDS } from '../connectors/types';
import { CAPABILITIES, getSynonymsForCapability, resolveConnectorKind, type Capability } from '../connectors/capabilities';

// LLM provider kinds are workspace INFRASTRUCTURE, not user-facing automation
// tools — an operator never lists "OpenAI" as a recipe tool the way they list
// "Stripe". Excluding them stops a token like "Google Sheets" (first word
// "google") from mis-resolving to the Gemini LLM connector. Mirrors the same
// LLM-kinds-are-absent decision in connectors/capabilities.ts.
const LLM_KINDS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'google', 'deepseek']);
const VALID_KINDS: ReadonlySet<string> = new Set(CONNECTOR_KINDS.filter((k) => !LLM_KINDS.has(k)));

export interface ResolvedTools {
  connectorKinds: string[];
  capabilities: string[];
  unresolvedTools: string[];
}

/** Split the free-text tools string into individual tool tokens.
 *  Splits on commas, slashes, "or", "&", "+" — but NOT spaces ("Twilio SMS"
 *  is one tool, "WhatsApp Business" is one tool). */
function tokenize(toolsRaw: string): string[] {
  return toolsRaw
    .split(/\s*,\s*|\s+or\s+|\s*\/\s*|\s*&\s*|\s*\+\s*/i)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/** Candidate normalized forms to try against resolveConnectorKind, in priority
 *  order. Handles "Google Calendar" → google_calendar alias, "Twilio SMS" →
 *  twilio (first word), "your CRM" → crm. */
function kindCandidates(token: string): string[] {
  const base = token.toLowerCase().trim().replace(/^your\s+/, '');
  const firstWord = base.split(/\s+/)[0] ?? base;
  const variants = [
    base,
    base.replace(/\s+/g, '_'),
    base.replace(/[^a-z0-9]+/g, '_'),
    base.replace(/[^a-z0-9]+/g, ''),
    firstWord,
  ];
  return Array.from(new Set(variants.filter(Boolean)));
}

/** Map a token to a capability by exact-name or synonym word match. */
function matchCapability(token: string): Capability | null {
  const base = token.toLowerCase().trim().replace(/^your\s+/, '');
  const words = new Set(base.split(/[^a-z0-9&]+/).filter(Boolean));
  for (const cap of CAPABILITIES) {
    if (base === cap || words.has(cap)) return cap;
    for (const syn of getSynonymsForCapability(cap)) {
      if (base === syn || words.has(syn)) return cap;
    }
  }
  return null;
}

export function resolveTools(toolsRaw: string): ResolvedTools {
  const connectorKinds = new Set<string>();
  const capabilities = new Set<string>();
  const unresolved = new Map<string, string>(); // lowercased → original casing

  for (const token of tokenize(toolsRaw)) {
    let resolvedKind: string | null = null;
    for (const cand of kindCandidates(token)) {
      const hit = resolveConnectorKind(cand, VALID_KINDS);
      if (hit) {
        resolvedKind = hit.kind;
        break;
      }
    }
    if (resolvedKind) {
      connectorKinds.add(resolvedKind);
      continue;
    }
    const cap = matchCapability(token);
    if (cap) {
      capabilities.add(cap);
      continue;
    }
    unresolved.set(token.toLowerCase(), token);
  }

  return {
    connectorKinds: Array.from(connectorKinds).sort(),
    capabilities: Array.from(capabilities).sort(),
    unresolvedTools: Array.from(unresolved.values()),
  };
}
