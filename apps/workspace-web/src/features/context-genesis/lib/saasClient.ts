// Context Genesis (B4 · G5b) — client-side SaaS discovery. The sweep snapshot already streams the
// classified senders to the FE (for the dual-world tree), so the connect-more panel derives the tools
// you pay for right here — no extra round-trip. A bulk organisation sender with a billing signal is a
// SaaS tool; active (recent) vs dormant ("still charging you?"); mapped to a connectable connector when
// we have one. Mirrors the server SaasDiscovery heuristic (kept deliberately small). Pure + tested.

import type { SenderProfile, SaasTool } from './types'

const DAY_MS = 86_400_000
const ACTIVE_WINDOW_DAYS = 90

const DOMAIN_CONNECTOR: Record<string, string> = {
  'stripe.com': 'stripe', 'slack.com': 'slack', 'github.com': 'github', 'notion.so': 'notion',
  'linear.app': 'linear', 'hubspot.com': 'hubspot', 'salesforce.com': 'salesforce', 'atlassian.net': 'jira',
  'intercom.io': 'intercom', 'zendesk.com': 'zendesk', 'qonto.com': 'qonto', 'revolut.com': 'revolut',
  'wise.com': 'wise', 'mercury.com': 'mercury', 'brex.com': 'brex', 'ramp.com': 'ramp',
  'airtable.com': 'airtable', 'supabase.com': 'supabase', 'cloudflare.com': 'cloudflare', 'zapier.com': 'zapier',
}
const KNOWN_BILLING = new Set(['webflow.com', 'loom.com', 'figma.com', 'vercel.com', 'netlify.com', 'mailchimp.com', 'sentry.io'])

export function mapDomainToConnector(domain: string): string | null {
  const d = domain.toLowerCase()
  if (DOMAIN_CONNECTOR[d]) return DOMAIN_CONNECTOR[d]
  for (const known of Object.keys(DOMAIN_CONNECTOR)) if (d === known || d.endsWith('.' + known)) return DOMAIN_CONNECTOR[known]
  return null
}

function looksLikeSaas(s: SenderProfile, connectorKind: string | null): boolean {
  if (s.role === 'person' || !s.bulk) return false
  const d = s.domain.toLowerCase()
  return s.sensitivity === 'financial' || connectorKind !== null || KNOWN_BILLING.has(d) || [...KNOWN_BILLING].some((k) => d.endsWith('.' + k))
}

export function discoverSaasTools(senders: SenderProfile[], now: number): SaasTool[] {
  const byDomain = new Map<string, SaasTool>()
  for (const s of senders) {
    const connectorKind = mapDomainToConnector(s.domain)
    if (!looksLikeSaas(s, connectorKind)) continue
    const lastSeenDays = Math.max(0, Math.round((now - s.lastSeen) / DAY_MS))
    const tool: SaasTool = {
      name: s.name || s.domain, domain: s.domain,
      status: lastSeenDays <= ACTIVE_WINDOW_DAYS ? 'active' : 'dormant',
      lastSeenDays, spend: s.sensitivity === 'financial' || KNOWN_BILLING.has(s.domain.toLowerCase()), connectorKind,
    }
    const prev = byDomain.get(tool.domain)
    if (!prev || tool.lastSeenDays < prev.lastSeenDays) byDomain.set(tool.domain, tool)
  }
  return [...byDomain.values()].sort(
    (a, b) =>
      Number(b.status === 'active') - Number(a.status === 'active') ||
      Number(!!b.connectorKind) - Number(!!a.connectorKind) ||
      a.lastSeenDays - b.lastSeenDays,
  )
}
