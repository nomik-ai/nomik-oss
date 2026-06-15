// next-UX onboarding magic-moment — pure, fail-soft domain enrichment. An email/domain → an industry
// guess, the tool-stack that industry usually runs, the squad-intent tokens that feed proposeTemplate,
// and the connectors that stack implies (discovery cards — never auto-connect). LOCAL heuristic, zero
// network: a brand-new workspace has no connector bound yet, so the first-run "magic moment" can't depend
// on an external API (same reason proposeTemplate is deterministic). This is the SEAM — a real provider
// (Clearbit/Apollo) drops in later as an alternate enrichDomain without changing a caller. Unit-tested.

export interface ProposedConnector {
  kind: string
  label: string
  rationale: string
}

export interface DomainEnrichment {
  domain: string | null
  /** A consumer mailbox (gmail/outlook/…) — no company to enrich, so we don't guess an industry. */
  personal: boolean
  industry: string | null
  /** Likely tools this kind of business runs (display chips). */
  stack: string[]
  /** Squad-intent hints fed into proposeTemplate so the domain biases the suggested squad. */
  intentTokens: string[]
  /** The connectors the stack implies — discovery proposals, the user binds them in Integrations. */
  connectors: ProposedConnector[]
}

const CONSUMER = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com',
  'aol.com', 'gmx.com', 'mail.com', 'zoho.com', 'fastmail.com',
])

// industry → the stack it usually runs + the squad-intent tokens it implies.
const PROFILE: Record<string, { stack: string[]; intent: string[] }> = {
  'SaaS / software': { stack: ['GitHub', 'Slack', 'Linear', 'Stripe', 'HubSpot'], intent: ['saas', 'product', 'engineering', 'ship'] },
  'E-commerce': { stack: ['Shopify', 'Stripe', 'Klaviyo', 'Gmail'], intent: ['ecommerce', 'customers', 'support', 'operations'] },
  'Agency / marketing': { stack: ['Slack', 'HubSpot', 'Google Calendar', 'QuickBooks'], intent: ['marketing', 'growth', 'content', 'campaigns'] },
  'Professional services': { stack: ['Gmail', 'Google Calendar', 'QuickBooks', 'DocuSign'], intent: ['operations', 'invoices', 'admin', 'clients'] },
}
// Mail + calendar + chat — what almost every team connects first, when we can't pin an industry.
const DEFAULT_STACK = ['Gmail', 'Google Calendar', 'Slack']

// tool display name → the connector kind to propose (best-effort; the registry is the authority at bind).
const TOOL_CONNECTOR: Record<string, { kind: string; label: string }> = {
  Gmail: { kind: 'gmail', label: 'Gmail' },
  'Google Calendar': { kind: 'google_calendar', label: 'Google Calendar' },
  Slack: { kind: 'slack', label: 'Slack' },
  Stripe: { kind: 'stripe', label: 'Stripe' },
  HubSpot: { kind: 'hubspot', label: 'HubSpot' },
  GitHub: { kind: 'github', label: 'GitHub' },
  Linear: { kind: 'linear', label: 'Linear' },
  Shopify: { kind: 'shopify', label: 'Shopify' },
  Klaviyo: { kind: 'klaviyo', label: 'Klaviyo' },
  QuickBooks: { kind: 'quickbooks', label: 'QuickBooks' },
  DocuSign: { kind: 'docusign', label: 'DocuSign' },
}

/** Pull a bare registrable domain out of an email or a URL/host. Returns null when there's nothing usable. */
export function domainOf(input: string | null | undefined): string | null {
  if (!input) return null
  let s = input.trim().toLowerCase()
  if (!s) return null
  const at = s.lastIndexOf('@')
  if (at >= 0) s = s.slice(at + 1)
  s = s.replace(/^https?:\/\//, '').split('/')[0]!.split(':')[0]!
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : null
}

function inferIndustry(domain: string): string | null {
  const tld = domain.slice(domain.lastIndexOf('.') + 1)
  if (/\.(store|shop)$/.test(domain) || /(shop|store|cart|commerce|retail|goods)/.test(domain)) return 'E-commerce'
  if (/(agency|studio|labs|creative|media|marketing|collective)/.test(domain)) return 'Agency / marketing'
  if (/(law|legal|account|accounting|finance|advisory|consult|consulting|cpa|tax|partners)/.test(domain)) return 'Professional services'
  if (['io', 'ai', 'dev', 'tech', 'app', 'sh', 'cloud'].includes(tld) || /(software|cloud|data|labs|hq|app|tech)/.test(domain)) return 'SaaS / software'
  return null
}

/** Enrich an email/domain into the onboarding magic-moment payload. Always returns a value (fail-soft):
 *  an empty/unknown input yields a personal-or-blank result, never throws. */
export function enrichDomain(input: string | null | undefined): DomainEnrichment {
  const domain = domainOf(input)
  if (!domain) return { domain: null, personal: false, industry: null, stack: [], intentTokens: [], connectors: [] }
  if (CONSUMER.has(domain)) return { domain, personal: true, industry: null, stack: [], intentTokens: [], connectors: [] }

  const industry = inferIndustry(domain)
  const profile = industry ? PROFILE[industry] : null
  const stack = profile?.stack ?? DEFAULT_STACK
  const intentTokens = profile?.intent ?? []
  const connectors: ProposedConnector[] = stack
    .map((tool) => TOOL_CONNECTOR[tool])
    .filter((c): c is { kind: string; label: string } => !!c)
    .map((c) => ({ kind: c.kind, label: c.label, rationale: industry ? `${industry} teams usually run ${c.label}` : `Most teams start with ${c.label}` }))

  return { domain, personal: false, industry, stack, intentTokens, connectors }
}
