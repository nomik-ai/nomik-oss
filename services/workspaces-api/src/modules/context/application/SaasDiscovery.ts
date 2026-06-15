// 🔵 APPLICATION LAYER — B4 Context Genesis: SaaS discovery (CONTEXT-GENESIS §flywheel; 05b G5b /
// 05c CM4). Nearly free from the scan: a sender with bulk markers (List-Id/List-Unsubscribe) +
// transactional/billing signals = a SaaS tool you pay for. Category tools routinely find 20–40% more
// subscriptions than the owner tracks. Each tool is either ACTIVE (recent) or DORMANT ("still charging
// you?" — a win on its own, surface don't hide), and may map to a CONNECTABLE connector (the seed →
// connection → deeper-context compounding loop). Pure + deterministic — no LLM, no I/O.

import type { SenderProfile } from '../domain/sweep';

export interface SaasTool {
  name: string;
  domain: string;
  status: 'active' | 'dormant';
  lastSeenDays: number;
  /** A paid-subscription signal (financial sensitivity / a known billing domain). */
  spend: boolean;
  /** The connector kind this tool maps to (connectable), or null if we have no connector for it. */
  connectorKind: string | null;
}

const DAY_MS = 86_400_000;
const ACTIVE_WINDOW_DAYS = 90; // seen within 90d → active; else dormant ("still charging you?")

// A swept sender-domain → a connectable connector kind (a curated slice of the registry's kinds).
// The seed (an inbox crumb) becomes a connection that compounds the context (Stripe → live MRR).
const DOMAIN_CONNECTOR: Record<string, string> = {
  'stripe.com': 'stripe', 'slack.com': 'slack', 'github.com': 'github', 'notion.so': 'notion',
  'linear.app': 'linear', 'hubspot.com': 'hubspot', 'salesforce.com': 'salesforce', 'atlassian.net': 'jira',
  'intercom.io': 'intercom', 'zendesk.com': 'zendesk', 'qonto.com': 'qonto', 'revolut.com': 'revolut',
  'wise.com': 'wise', 'mercury.com': 'mercury', 'brex.com': 'brex', 'ramp.com': 'ramp',
  'airtable.com': 'airtable', 'supabase.com': 'supabase', 'cloudflare.com': 'cloudflare', 'zapier.com': 'zapier',
};

// Domains that bill but we don't (yet) have a connector for — still a SaaS tool, still surfaced.
const KNOWN_BILLING = new Set(['webflow.com', 'loom.com', 'figma.com', 'vercel.com', 'netlify.com', 'mailchimp.com', 'sentry.io']);

/** Map a sender domain to a connectable connector kind (root-domain match), or null. */
export function mapDomainToConnector(domain: string): string | null {
  const d = domain.toLowerCase();
  if (DOMAIN_CONNECTOR[d]) return DOMAIN_CONNECTOR[d];
  // root-domain match (sub.stripe.com → stripe.com)
  for (const known of Object.keys(DOMAIN_CONNECTOR)) {
    if (d === known || d.endsWith('.' + known)) return DOMAIN_CONNECTOR[known];
  }
  return null;
}

function looksLikeSaas(s: SenderProfile, connectorKind: string | null): boolean {
  // A SaaS tool is an automated organisation sender (bulk markers, not a person) with a billing signal:
  // a financial tier, a known billing domain, or a connector mapping. Owner replies don't make it not-a-tool.
  if (s.role === 'person' || !s.bulk) return false;
  const d = s.domain.toLowerCase();
  return s.sensitivity === 'financial' || connectorKind !== null || KNOWN_BILLING.has(d) || [...KNOWN_BILLING].some((k) => d.endsWith('.' + k));
}

/** Discover the SaaS tools in a classified sender set — active vs dormant, with connectable mapping. */
export function discoverSaasTools(senders: SenderProfile[], now: number): SaasTool[] {
  const tools: SaasTool[] = [];
  for (const s of senders) {
    const connectorKind = mapDomainToConnector(s.domain);
    if (!looksLikeSaas(s, connectorKind)) continue;
    const lastSeenDays = Math.max(0, Math.round((now - s.lastSeen) / DAY_MS));
    tools.push({
      name: s.name || s.domain,
      domain: s.domain,
      status: lastSeenDays <= ACTIVE_WINDOW_DAYS ? 'active' : 'dormant',
      lastSeenDays,
      spend: s.sensitivity === 'financial' || KNOWN_BILLING.has(s.domain.toLowerCase()),
      connectorKind,
    });
  }
  // Active + connectable first (the strongest connect-more candidates), then dormant by recency.
  return dedupeByDomain(tools).sort(
    (a, b) =>
      Number(b.status === 'active') - Number(a.status === 'active') ||
      Number(!!b.connectorKind) - Number(!!a.connectorKind) ||
      a.lastSeenDays - b.lastSeenDays,
  );
}

function dedupeByDomain(tools: SaasTool[]): SaasTool[] {
  const seen = new Map<string, SaasTool>();
  for (const t of tools) {
    const prev = seen.get(t.domain);
    if (!prev || t.lastSeenDays < prev.lastSeenDays) seen.set(t.domain, t);
  }
  return [...seen.values()];
}
