// Connector capabilities + aliases — the model-facing intent layer.
//
// Why a separate module:
//   - The fleet thinks in intents ("email", "calendar"), not in vendor names
//     ("google_workspace"). Without this layer, Nomik tried kind:"gmail" → server
//     said "unknown kind" → Nomik retried with kind:"google_workspace" → only then
//     succeeded. The alias map turns the first attempt into a hit.
//   - Capabilities also drive "what should we use for X?" reasoning without
//     enumerating every connector by name.
//
// Layout:
//   - registry.ts stays clean — vendor surface only (kinds, OAuth, actions).
//   - capabilities.ts (this file) carries the model-facing taxonomy.
//   - The catalog endpoint joins both at projection time; the agent surface
//     sees `capabilities` + `aliases` inline on every catalog row.
//
// Contributing: add the new kind to KIND_CAPABILITIES below; aliases go in
// KIND_ALIASES. Keep both arrays SMALL — a long alias list dilutes precision
// (the model picks the wrong one). 0–3 aliases per kind is the norm.

import type { ConnectorKind } from './types.js';

/** Coarse-grained intent tags. Sized so the model can reliably map a free-text
 *  user need to ≥1 capability without ambiguity. Keep the list curated — adding
 *  a new capability needs a real intent the model can plausibly emit. */
export const CAPABILITIES = [
  'email',                // Inbox read/send/labels (Gmail today; Outlook later).
  'calendar',             // Event read/create/move (Google Calendar; Outlook Cal later).
  'scheduling',           // Booking links, availability, meeting setup (calendar subset; Calendly later).
  'cloud_storage',        // File CRUD (Drive; Dropbox later).
  'notes_docs',           // Long-form notes / wikis (Notion).
  'chat',                 // Team chat (Slack).
  'messaging',            // Out-of-band messaging (WhatsApp, Twilio SMS).
  'voice',                // Phone / agent voice (Vapi, Twilio, LiveKit, Deepgram, Cartesia).
  'support_inbox',        // Customer support tickets (Intercom, Zendesk).
  'crm',                  // Customer/contact management (HubSpot, Salesforce).
  'issue_tracker',        // Engineering issue board (GitHub Issues, Jira, Linear).
  'code_hosting',         // Source-code host (GitHub).
  'payments',             // Checkout / charge / refund (Stripe, Lemon Squeezy, Paddle).
  'subscriptions',        // Recurring billing lifecycle (Stripe Billing, Paddle, Lemon Squeezy).
  'invoicing',            // Invoice issuance + dunning (Stripe Invoices, Qonto invoices).
  'banking',              // Business banking + reconciliation (Qonto, Mercury, Brex, Ramp,
                          // Revolut, Wise, Plaid, GoCardless).
  'expense_management',   // Corporate cards + expense workflows (Brex, Ramp).
  'accounting',           // Books / ledger / receivables (Qonto accounting surface; Xero/Quickbooks later).
  'database',             // Tables / structured store (Supabase, Airtable).
  'infra',                // DNS / edge / Workers (Cloudflare).
  'automation',           // Zap/flow orchestration (Zapier).
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** Kind → capabilities. Only kinds in this map carry capabilities; missing kinds
 *  default to [] (still surfaced, just not capability-routable yet).
 *
 *  LLM kinds (`anthropic`, `openai`, `google`) are INTENTIONALLY absent — they're
 *  workspace-infrastructure, not user-intent surfaces. An operator never types "I
 *  need an LLM provider" the way they say "I need email"; LLM selection happens
 *  in the agent persona model field, not via capability routing. Keep them out
 *  so capability_resolve doesn't mis-rank them above the actual workflow tools. */
const KIND_CAPABILITIES: Readonly<Partial<Record<ConnectorKind, readonly Capability[]>>> = {
  google_workspace: ['email', 'calendar', 'scheduling', 'cloud_storage'],
  slack: ['chat'],
  github: ['code_hosting', 'issue_tracker'],
  jira: ['issue_tracker'],
  linear: ['issue_tracker'],
  notion: ['notes_docs'],
  hubspot: ['crm'],
  salesforce: ['crm'],
  intercom: ['support_inbox'],
  zendesk: ['support_inbox'],
  whatsapp: ['messaging'],
  twilio: ['messaging', 'voice'],
  vapi: ['voice'],
  livekit_voice: ['voice'],
  deepgram: ['voice'],
  cartesia: ['voice'],
  stripe: ['payments', 'subscriptions', 'invoicing'],
  lemon_squeezy: ['payments', 'subscriptions'],
  paddle: ['payments', 'subscriptions'],
  qonto: ['banking', 'accounting', 'invoicing'],
  revolut: ['banking'],
  wise: ['banking'],
  mercury: ['banking', 'accounting'],
  brex: ['banking', 'expense_management'],
  ramp: ['banking', 'expense_management'],
  plaid: ['banking'],
  gocardless: ['banking', 'subscriptions'],
  supabase: ['database'],
  airtable: ['database'],
  cloudflare: ['infra'],
  zapier: ['automation'],
};

/** CONNECTOR-PLANE-V2 §5 — capability synonyms. Each capability lists the 3–8 phrasings
 *  an operator (or model relaying their intent) is most likely to use. The synonym layer
 *  bridges the gap between "look up a customer" → `crm` without needing a transformer
 *  embedding runtime; works because the capability taxonomy is small + curated.
 *
 *  Contract: every Capability has ≥3 synonyms (CI gate test:capability-synonyms-cover-taxonomy).
 *  Synonyms are case-insensitively token-matched; don't include the capability name itself —
 *  that's already an exact-token band in the ranker. */
const CAPABILITY_SYNONYMS: Readonly<Record<Capability, readonly string[]>> = {
  email: ['mail', 'inbox', 'mailbox', 'message', 'gmail', 'outlook'],
  calendar: ['event', 'meeting', 'appointment', 'cal'],
  scheduling: ['booking', 'availability', 'schedule', 'appointment', 'calendly'],
  cloud_storage: ['file', 'files', 'drive', 'storage', 'document', 'attachment', 'upload'],
  notes_docs: ['notes', 'doc', 'docs', 'wiki', 'page', 'document'],
  chat: ['slack', 'channel', 'team-chat', 'dm'],
  messaging: ['sms', 'text', 'whatsapp', 'send-message', 'send-text'],
  voice: ['call', 'phone', 'dial', 'voicemail', 'ivr'],
  support_inbox: ['ticket', 'helpdesk', 'support', 'customer-support', 'zendesk', 'intercom'],
  crm: ['customer', 'contact', 'lead', 'account', 'prospect', 'pipeline', 'salesforce', 'hubspot'],
  issue_tracker: ['issue', 'bug', 'ticket', 'task', 'jira', 'linear', 'github-issue'],
  code_hosting: ['repo', 'repository', 'pr', 'pull-request', 'git', 'commit', 'github'],
  payments: ['charge', 'checkout', 'payment', 'stripe', 'transaction', 'refund'],
  subscriptions: ['recurring', 'subscription', 'plan', 'membership', 'billing'],
  invoicing: ['invoice', 'bill', 'receipt', 'dunning'],
  banking: ['bank', 'account-balance', 'transfer', 'wire', 'iban', 'transactions'],
  expense_management: ['expense', 'reimbursement', 'corporate-card', 'spend', 'brex', 'ramp'],
  accounting: ['ledger', 'books', 'receivable', 'payable', 'p&l', 'reconciliation'],
  database: ['table', 'row', 'record', 'sql', 'supabase', 'airtable'],
  infra: ['dns', 'edge', 'cloudflare', 'workers', 'routing'],
  automation: ['zap', 'workflow', 'flow', 'trigger', 'zapier'],
};

/** Alias → canonical kind. Keep TINY — every alias is a chance to mis-route
 *  ambiguous intent. Each entry must be unambiguous (no alias should plausibly
 *  point at two different connectors). */
const KIND_ALIASES: Readonly<Record<string, ConnectorKind>> = {
  // Google Workspace (one OAuth, three composite surfaces). The model thinks of
  // these as separate products; the platform bundles them. Aliases close the gap.
  gmail: 'google_workspace',
  google_mail: 'google_workspace',
  gcal: 'google_workspace',
  google_calendar: 'google_workspace',
  gdrive: 'google_workspace',
  google_drive: 'google_workspace',
  google_docs: 'google_workspace',
  googledocs: 'google_workspace',
  gworkspace: 'google_workspace',
  // GitHub — `gh` is the dominant shorthand in dev contexts.
  gh: 'github',
};

/** Reverse index — kind → aliases[] — for the catalog projection. */
const ALIASES_BY_KIND: ReadonlyMap<ConnectorKind, readonly string[]> = (() => {
  const out = new Map<ConnectorKind, string[]>();
  for (const [alias, kind] of Object.entries(KIND_ALIASES)) {
    const list = out.get(kind) ?? [];
    list.push(alias);
    out.set(kind, list);
  }
  // Freeze each inner array so callers can't mutate.
  return new Map(Array.from(out.entries(), ([k, v]) => [k, Object.freeze(v.slice().sort())]));
})();

/** Get capabilities for a kind (empty array if none declared). */
export function getCapabilities(kind: ConnectorKind): readonly Capability[] {
  return KIND_CAPABILITIES[kind] ?? [];
}

/** Get synonyms for a single capability (3+ entries, CI-enforced). */
export function getSynonymsForCapability(cap: Capability): readonly string[] {
  return CAPABILITY_SYNONYMS[cap] ?? [];
}

/** CONNECTOR-PLANE-V2 §5 — flatten the synonyms of all the capabilities a kind declares.
 *  Used by the agent-side projection so the ranker can score "look up a customer" → kinds
 *  declaring `crm` without needing each kind to redeclare CRM synonyms. Deduplicated;
 *  empty if the kind has no capabilities. */
export function getSynonymsForKind(kind: ConnectorKind): readonly string[] {
  const caps = getCapabilities(kind);
  if (caps.length === 0) return [];
  const out = new Set<string>();
  for (const cap of caps) for (const s of getSynonymsForCapability(cap)) out.add(s);
  return Array.from(out);
}

/** Get aliases that resolve to this kind (empty array if none). */
export function getAliases(kind: ConnectorKind): readonly string[] {
  return ALIASES_BY_KIND.get(kind) ?? [];
}

/** Resolve a (possibly-aliased) input string to its canonical kind, or null if
 *  the input is neither a canonical kind nor a known alias. Caller passes the
 *  set of valid canonical kinds (typically `new Set(listConnectors().map(c=>c.kind))`)
 *  so this module stays decoupled from registry.ts.
 *
 *  Returns `{kind, resolvedFromAlias}` — when an alias was used, the catalog
 *  caller surfaces a hint to the operator (e.g. "Gmail is part of Google
 *  Workspace — connecting it also enables Drive + Calendar"). */
export function resolveConnectorKind(
  input: string,
  validKinds: ReadonlySet<string>,
): { kind: string; resolvedFromAlias: string | null } | null {
  const norm = String(input || '').trim().toLowerCase();
  if (!norm) return null;
  if (validKinds.has(norm)) return { kind: norm, resolvedFromAlias: null };
  const aliased = KIND_ALIASES[norm];
  if (aliased && validKinds.has(aliased)) {
    return { kind: aliased, resolvedFromAlias: norm };
  }
  return null;
}

/** Find canonical kinds that satisfy a capability. Returns the kinds in
 *  insertion-order-stable form so the catalog's natural listing order surfaces. */
export function findKindsByCapability(cap: Capability): readonly ConnectorKind[] {
  const out: ConnectorKind[] = [];
  for (const [k, caps] of Object.entries(KIND_CAPABILITIES) as Array<[ConnectorKind, readonly Capability[]]>) {
    if (caps.includes(cap)) out.push(k);
  }
  return out;
}
