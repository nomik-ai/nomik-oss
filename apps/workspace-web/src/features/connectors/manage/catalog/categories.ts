// 🟦 PRESENTATION DATA — connector → category grouping for the Integrations Index.
//
// The catalog endpoint returns a flat list of CatalogEntry, each carrying the
// backend descriptor's free-text `category` (e.g. 'E-commerce', 'Accounting').
// There are ~400 distinct free-text categories across ~700 connectors, so instead
// of a per-kind map we bucket those strings into a small, scannable set of display
// sections via ordered keyword rules (`bucketForCategoryText`). This is robust to
// new connectors: a new descriptor with "X accounting" buckets correctly without a
// frontend edit. Grouping lives here (not the backend) because it's a UX concern
// that can evolve without a schema change; anything we can't classify falls into
// 'other' so the page never drops a connector silently.

import { isFeLlmKind } from '@nomik/widgets/connectors/llmProviders'
import type { CatalogEntry, ConnectorKind } from '../api/connectionsApi'

export type ConnectorCategory =
  | 'ai'
  | 'communication'
  | 'crm'
  | 'marketing'
  | 'commerce'
  | 'payments'
  | 'banking'
  | 'accounting'
  | 'productivity'
  | 'developer'
  | 'hr'
  | 'industry'
  | 'automation'
  | 'other'

export interface CategoryMeta {
  /** Section heading. */
  readonly label: string
  /** One-line context shown under the heading. */
  readonly description: string
  /** Render order — lower = earlier on the page. AI first because connecting
   *  one boots the fleet, which is the page's primary value proposition. */
  readonly order: number
}

export const CATEGORY_META: Readonly<Record<ConnectorCategory, CategoryMeta>> = Object.freeze({
  ai: {
    label: 'AI providers',
    description: 'Connecting one boots the fleet — agents go from dormant to ready.',
    order: 1,
  },
  communication: {
    label: 'Communication',
    description: 'Messaging, voice, video, telephony.',
    order: 2,
  },
  crm: {
    label: 'CRM, sales & support',
    description: 'Pipelines, outreach, enrichment, customer support.',
    order: 3,
  },
  marketing: {
    label: 'Marketing & social',
    description: 'Campaigns, social, SEO, reviews, surveys, events.',
    order: 4,
  },
  commerce: {
    label: 'E-commerce & logistics',
    description: 'Storefronts, marketplaces, inventory, shipping, fulfilment.',
    order: 5,
  },
  payments: {
    label: 'Payments & billing',
    description: 'Processors, subscriptions, payouts, merchant-of-record.',
    order: 6,
  },
  banking: {
    label: 'Banking & spend',
    description: 'Business accounts, open banking, spend & expense.',
    order: 7,
  },
  accounting: {
    label: 'Accounting & tax',
    description: 'Bookkeeping, invoicing, e-invoicing, tax & ERP.',
    order: 8,
  },
  productivity: {
    label: 'Productivity & docs',
    description: 'Projects, docs, calendar, forms, e-signature, design.',
    order: 9,
  },
  developer: {
    label: 'Developer, data & security',
    description: 'Code, infra, observability, analytics, identity, security.',
    order: 10,
  },
  hr: {
    label: 'HR & recruiting',
    description: 'Payroll, HRIS, recruiting, benefits, staffing.',
    order: 11,
  },
  industry: {
    label: 'Industry verticals',
    description: 'Tools built for one trade — real estate, automotive, legal, health, hospitality…',
    order: 12,
  },
  automation: {
    label: 'Automation',
    description: 'Cross-app workflow bridges & integration layers.',
    order: 13,
  },
  other: {
    label: 'Other',
    description: 'Unbucketed integrations.',
    order: 14,
  },
})

// Hand-built (non-marketplace) connectors carry no descriptor `category`, so we
// classify them here by kind. Marketplace kinds (~700) are classified from their
// `category` text by bucketForCategoryText below. LLM kinds are 'ai' (derived
// from the descriptor, so a new provider needs no edit).
const KIND_TO_CATEGORY: Readonly<Partial<Record<ConnectorKind, ConnectorCategory>>> = Object.freeze({
  // Communication
  slack: 'communication',
  whatsapp: 'communication',
  twilio: 'communication',
  vapi: 'communication',
  livekit_voice: 'communication',
  deepgram: 'communication',
  cartesia: 'communication',
  // CRM & customer success
  hubspot: 'crm',
  salesforce: 'crm',
  intercom: 'crm',
  zendesk: 'crm',
  // Productivity & work
  notion: 'productivity',
  linear: 'productivity',
  jira: 'productivity',
  google_workspace: 'productivity',
  airtable: 'productivity',
  // Code & infrastructure
  github: 'developer',
  supabase: 'developer',
  cloudflare: 'developer',
  // Payments & billing
  stripe: 'payments',
  lemon_squeezy: 'payments',
  paddle: 'payments',
  gocardless: 'payments',
  // Banking & spend
  qonto: 'banking',
  revolut: 'banking',
  wise: 'banking',
  mercury: 'banking',
  brex: 'banking',
  ramp: 'banking',
  plaid: 'banking',
  // Automation
  zapier: 'automation',
})

// Ordered keyword rules: the FIRST pattern that matches the free-text category
// wins, so more-specific buckets come first. Industry verticals lead — a domain
// like "real estate" or "automotive" should cluster its CRM/portal/payments tools
// together rather than scatter them across functional buckets.
const RULES: ReadonlyArray<readonly [RegExp, ConnectorCategory]> = [
  // ── Industry verticals (domain wins over function) ─────────────────────────
  [/real estate|property manag|landlord|tenant screen|\bmls\b|vacation rental|realtor/i, 'industry'],
  [/automotive|auto repair|auto parts|auto claims|auto reviews|auto valuation|\bdms\b|collision|towing|vehicle|dealer/i, 'industry'],
  [/\bfleet\b|fuel card|telematics/i, 'industry'],
  [/legal|lawyer|attorney|legislativ|legal deadlines|startup legal|\bclio\b/i, 'industry'],
  [/health|\behr\b|dental|medical|clinic|patient|prior authoriz|clearinghouse|credentialing|pharmac/i, 'industry'],
  [/hospitality|hotel|\bpms\b|restaurant|food delivery|reservation/i, 'industry'],
  [/salon|\bspa\b|wellness|fitness|\bgym\b|coaching|pet care|pet daycare|pet grooming|grooming|daycare|boarding/i, 'industry'],
  [/wedding|photograph|interior design|\bff&e\b|architect|construction|home design|home services/i, 'industry'],
  [/field service|\bfsm\b|gmao|inspection/i, 'industry'],
  [/insurance/i, 'industry'],
  [/\btravel\b|car rental|itinerar/i, 'industry'],
  [/nonprofit|non-profit|fundrais|donation|donor|volunteer|charit|corporate giving|membership mgmt|association crm/i, 'industry'],
  // ── HR & people ────────────────────────────────────────────────────────────
  [/payroll|\bhris\b|\bhcm\b|recruit|\bats\b|staffing|human resources|\bhr\b|benefits|meal voucher|vouchers|employer brand/i, 'hr'],
  // ── Accounting, invoicing & tax ──────────────────────────────────────────
  [/account(ing|ant|s payable|s receivable)|bookkeep|invoic|\berp\b|\btax\b|receipts|\bocr\b|\bvat\b|\boss\b|\bioss\b|peppol|\bctc\b|\bedi\b|ledger|practice mgmt/i, 'accounting'],
  // ── Banking & spend ──────────────────────────────────────────────────────
  [/banking|\bbank\b|\baisp\b|\bpisp\b|spend manag|\bexpense\b|treasury|cashflow|cash flow|factoring|cap table|equity|investor|wealth|neobank|corporate card|procurement/i, 'banking'],
  // ── Payments & billing ───────────────────────────────────────────────────
  [/payment|\bpsp\b|\bbnpl\b|buy-now-pay-later|pay-on-invoice|pay-by-bank|payout|acquirer|merchant|wallet|subscription|\bbilling\b|remittance|\ba2a\b|revenue manag|rewards/i, 'payments'],
  // ── E-commerce & logistics ───────────────────────────────────────────────
  [/e-?commerce|marketplace|\bpos\b|point of sale|inventory|wholesale|shipping|carrier|freight|logistics|delivery|fulfil|dropship|\breturns\b|supply.?chain|customs|duties|route optim|cross-border|warehouse|\boms\b|\bwms\b|\btms\b|package protection|cold-chain|shipment track|seller/i, 'commerce'],
  // ── CRM, sales & support ─────────────────────────────────────────────────
  [/\bcrm\b|sales|customer success|customer data|outreach|cold email|email finder|\blead|enrich|intent data|prospect|revenue intel|\bsdr\b|support|helpdesk|help center|help desk|ticketing|shared inbox|contact center|customer messaging|\bcpq\b|visitor (id|intel)|company data|business data|tech stack/i, 'crm'],
  // ── Marketing & content ──────────────────────────────────────────────────
  [/marketing|advertis|\bads\b|\bseo\b|newsletter|social|review|survey|\bnps\b|landing page|website builder|email validation|email verification|affiliate|referral|market research|campaign|product launch|\bevent/i, 'marketing'],
  // ── Communication ────────────────────────────────────────────────────────
  [/messaging|\bsms\b|\bcpaas\b|telephony|\bpbx\b|phone|call center|call control|\bvideo\b|podcast|audio|transactional email|community (chat|platform)|customer messaging|webinar/i, 'communication'],
  // ── Developer, data & security ───────────────────────────────────────────
  [/infra|cloud|\bci\/cd\b|code|observability|monitoring|uptime|status page|incident|\bitsm\b|analytics|feature flag|\bmdm\b|device mgmt|app distribution|app store|app review|changelog|secrets|identity|\beid\b|\bkyc\b|\bkyb\b|\baml\b|compliance|\bgrc\b|gdpr|consent|security|\bsiem\b|registry|enrichment|dependenc/i, 'developer'],
  // ── Productivity & docs ──────────────────────────────────────────────────
  [/project manag|work manag|docs|wiki|document|\bpdf\b|file storage|cloud storage|storage|scheduling|appointment|calendar|forms|time tracking|meeting|\bdesign\b|e-?sign|signature|translation|knowledge base|online course|\bcms\b|client (management|onboarding)|reminders|proposals|product (manag|adoption|feedback)|productivity|image generation|video clip|freelance/i, 'productivity'],
  // ── Automation & integration ─────────────────────────────────────────────
  [/automation|workflow|unified api|integration layer|\bipaas\b/i, 'automation'],
]

/** Bucket a free-text descriptor category (e.g. 'E-commerce returns') into one
 *  of the display sections, or null when nothing matches (→ caller falls back). */
export function bucketForCategoryText(text: string | null | undefined): ConnectorCategory | null {
  if (!text) return null
  for (const [re, bucket] of RULES) if (re.test(text)) return bucket
  return null
}

/** The display bucket for a catalog entry: LLM kinds → 'ai'; otherwise the
 *  backend descriptor category mapped to a bucket; then the hand-built kind map;
 *  finally 'other' so nothing is dropped. */
export function categoryForEntry(entry: Pick<CatalogEntry, 'kind' | 'category'>): ConnectorCategory {
  if (isFeLlmKind(entry.kind)) return 'ai'
  return bucketForCategoryText(entry.category) ?? KIND_TO_CATEGORY[entry.kind] ?? 'other'
}

/** Back-compat by-kind classifier (hand-built kinds + LLM). Prefer
 *  categoryForEntry when the catalog entry (with its backend category) is on hand. */
export function categoryFor(kind: ConnectorKind): ConnectorCategory {
  if (isFeLlmKind(kind)) return 'ai'
  return KIND_TO_CATEGORY[kind] ?? 'other'
}

/** Render order for the section list. Used by IntegrationsIndex to keep
 *  sections in a deterministic, value-led order regardless of catalog order. */
export const CATEGORY_ORDER: ReadonlyArray<ConnectorCategory> = Object.freeze(
  (Object.keys(CATEGORY_META) as ConnectorCategory[]).sort(
    (a, b) => CATEGORY_META[a].order - CATEGORY_META[b].order,
  ),
)
