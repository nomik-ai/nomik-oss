// 🟦 PRESENTATION DATA — per-kind catalog metadata.
//
// One source of truth for everything the Integrations Index needs ABOUT each
// connector that the catalog endpoint doesn't already carry: human description
// (one-liner under the displayName), brand color (hex — used to tint the logo
// + accent surfaces), and the docs link operators click when they want to
// register their own OAuth app.
//
// Why a separate file from connectionsApi.ts: keeps the API client free of
// design concerns (logos, copy, brand colors) and lets the catalog endpoint
// stay minimal (kind + displayName + authModes + scopes + configured). When a
// new connector lands we touch this file + the brand-logo wrapper + the
// workspaces-api registry — three additive edits, no scattered switches.

import type { AuthMode, ConnectorKind } from '../api/connectionsApi';
import { feLlmMetaEntries } from '@nomik/widgets/connectors/llmProviders';

/** One way to connect a provider — a "use case" the operator chooses between.
 *  Data-driven so a provider with several (Google Workspace: just-me vs
 *  whole-company; an LLM: paste-key vs federation; Microsoft 365 later: same
 *  shape) needs only a metadata entry, not bespoke card code. `setup` is the
 *  AuthMode the method drives (the catalog's authModes gate which are offered);
 *  `audience` lets the chooser tag each option so the user instantly sees which
 *  one is theirs. */
export interface ConnectMethod {
  readonly setup: AuthMode;
  /** Short choice label — "Just my account", "My whole company", "Paste API key". */
  readonly label: string;
  /** One line under the label in the chooser. */
  readonly blurb: string;
  /** Who this path is for — drives the chip in the chooser. */
  readonly audience: 'individual' | 'admin';
}

export interface ConnectorMeta {
  /** One-liner under the displayName on the card. Keep <80 chars. */
  readonly description: string;
  /** Brand color hex (no #). Used to tint the SVG logo + accent UI. */
  readonly brandHex: string;
  /** Provider's OAuth app registration page — surfaced as a help link
   *  on the card when the operator hasn't configured the OAuth env vars
   *  yet. Pure docs link; opens in a new tab. */
  readonly registerAppUrl?: string;
  /** Connection methods, when the provider has more than one meaningful way to
   *  connect (the chooser sheet renders these). Omit for single-method
   *  connectors — `connectMethodsFor` derives a default from `authModes`. */
  readonly methods?: readonly ConnectMethod[];
}

// Non-LLM connector metadata, hand-authored (Partial so the per-entry shape is
// still checked against ConnectorMeta). The LLM kinds come from the descriptor
// spread in CONNECTOR_META below — so a new LLM provider needs no edit here.
const NON_LLM_META: Readonly<Partial<Record<ConnectorKind, ConnectorMeta>>> = Object.freeze({
  // ── WS4 Phase 1 OAuth ────────────────────────────────────────────────────
  stripe: {
    description: 'Payments, subscriptions, customers. OAuth via Stripe Connect.',
    brandHex: '635BFF',
    registerAppUrl: 'https://dashboard.stripe.com/settings/connect',
  },
  slack: {
    description: 'Post messages, DM users, react. OAuth-connected workspace.',
    brandHex: '4A154B',
    registerAppUrl: 'https://api.slack.com/apps',
  },
  github: {
    description: 'PRs, issues, code search, checks. OAuth-connected org.',
    brandHex: '181717',
    registerAppUrl: 'https://github.com/settings/developers',
  },
  // ── Marketplace SaaS ─────────────────────────────────────────────────────
  hubspot: {
    description: 'CRM contacts + deals + companies. OAuth-connected portal.',
    brandHex: 'FF7A59',
    registerAppUrl: 'https://developers.hubspot.com/get-started',
  },
  notion: {
    description: 'Pages, databases, blocks. OAuth-connected workspace.',
    brandHex: '000000',
    registerAppUrl: 'https://www.notion.so/my-integrations',
  },
  linear: {
    description: 'Issues, projects, cycles. OAuth-connected team.',
    brandHex: '5E6AD2',
    registerAppUrl: 'https://linear.app/settings/api/applications',
  },
  google_workspace: {
    description: 'Gmail + Drive + Calendar. Connect your account or your whole company.',
    brandHex: '4285F4',
    registerAppUrl: 'https://console.cloud.google.com/apis/credentials',
    methods: [
      { setup: 'oauth', label: 'Just my account', audience: 'individual', blurb: 'Your Gmail, Calendar & Drive. One sign-in.' },
      { setup: 'google_dwd', label: 'My whole company', audience: 'admin', blurb: 'Every employee’s mail, calendar & drive — a Workspace admin authorizes once (~5 min).' },
    ],
  },
  salesforce: {
    description: 'Accounts, opportunities, tasks. OAuth-connected org.',
    brandHex: '00A1E0',
    registerAppUrl: 'https://help.salesforce.com/s/articleView?id=sf.connected_app_create.htm',
  },
  jira: {
    description: 'Issues, transitions, sprints. Atlassian 3LO OAuth.',
    brandHex: '0052CC',
    registerAppUrl: 'https://developer.atlassian.com/console/myapps/',
  },
  intercom: {
    description: 'Contacts, conversations, tags. OAuth-connected workspace.',
    brandHex: '1F8DED',
    registerAppUrl: 'https://app.intercom.com/a/apps/_/developer-hub',
  },
  zendesk: {
    description: 'Tickets, users, agents. OAuth-connected subdomain.',
    brandHex: '03363D',
    registerAppUrl: 'https://developer.zendesk.com/documentation/api-basics/security-and-auth/using-oauth-authentication-with-your-application/',
  },
  // ── Omnichannel messaging / voice ────────────────────────────────────────
  whatsapp: {
    description: 'WhatsApp Business messaging. Embedded Signup OAuth or token.',
    brandHex: '25D366',
    registerAppUrl: 'https://developers.facebook.com/docs/whatsapp/cloud-api',
  },
  twilio: {
    description: 'SMS + voice calls (inbound + outbound). Account SID + token.',
    brandHex: 'F22F46',
    registerAppUrl: 'https://console.twilio.com/',
  },
  vapi: {
    description: 'AI-native conversational voice agent (in/out calls). Bearer token.',
    brandHex: '5DFECA',
    registerAppUrl: 'https://dashboard.vapi.ai/api-keys',
  },
  livekit_voice: {
    description: 'Real-time voice agents — rooms, SIP & telephony. API key + secret.',
    brandHex: '1FD5C9',
    registerAppUrl: 'https://cloud.livekit.io/projects/p_/settings/keys',
  },
  deepgram: {
    description: 'Speech-to-text for voice calls. Bring your own Deepgram key.',
    brandHex: '13EF93',
    registerAppUrl: 'https://console.deepgram.com/',
  },
  cartesia: {
    description: 'Text-to-speech for voice calls. Bring your own Cartesia key.',
    brandHex: '6C47FF',
    registerAppUrl: 'https://play.cartesia.ai/keys',
  },
  // ── Financial — EU banking ───────────────────────────────────────────────
  qonto: {
    description: 'EU B2B banking — accounts, transactions, SEPA transfers, invoicing.',
    brandHex: '1F2937',
    registerAppUrl: 'https://app.qonto.com/settings/api',
  },
  revolut: {
    description: 'Multi-currency business accounts, cards, FX. OAuth (Business API).',
    brandHex: '0075EB',
    registerAppUrl: 'https://business.revolut.com/settings/api',
  },
  wise: {
    description: 'Multi-currency balances + FX transfers. API token + profile id.',
    brandHex: '9FE870',
    registerAppUrl: 'https://wise.com/settings/api-tokens',
  },
  // ── Financial — US biz banking + corporate cards ─────────────────────────
  mercury: {
    description: 'US business banking — accounts, ACH/wire/check, statements.',
    brandHex: '5B5BD6',
    registerAppUrl: 'https://app.mercury.com/settings/tokens',
  },
  brex: {
    description: 'Corporate cards + spend management. OAuth-connected account.',
    brandHex: 'E1E6FB',
    registerAppUrl: 'https://dashboard.brex.com/p/integrations',
  },
  ramp: {
    description: 'B2B spend mgmt — cards, transactions, bill-pay, reimbursements.',
    brandHex: 'FFE600',
    registerAppUrl: 'https://app.ramp.com/developer-api',
  },
  // ── Financial — aggregation / open banking / MoR ─────────────────────────
  plaid: {
    description: 'Bank-account aggregation — Link, transactions, balance, identity.',
    brandHex: '111111',
    registerAppUrl: 'https://dashboard.plaid.com/team/keys',
  },
  gocardless: {
    description: 'EU SEPA direct-debit — customers, mandates, payments, subscriptions.',
    brandHex: '021E3A',
    registerAppUrl: 'https://manage.gocardless.com/developers/access-tokens',
  },
  lemon_squeezy: {
    description: 'Merchant-of-record SaaS billing — orders, subscriptions, discounts.',
    brandHex: 'FFC233',
    registerAppUrl: 'https://app.lemonsqueezy.com/settings/api',
  },
  paddle: {
    description: 'Merchant-of-record SaaS billing v2 — subscriptions, transactions, prices.',
    brandHex: 'FDDD35',
    registerAppUrl: 'https://vendors.paddle.com/authentication',
  },
  // ── Developer / no-code data platforms ───────────────────────────────────
  supabase: {
    description: 'BaaS — Postgres CRUD, RPC, Storage. service_role key (bypass-RLS).',
    brandHex: '3ECF8E',
    registerAppUrl: 'https://supabase.com/dashboard/project/_/settings/api',
  },
  airtable: {
    description: 'No-code DB — bases, tables, records CRUD + JS formula queries.',
    brandHex: 'FCB400',
    registerAppUrl: 'https://airtable.com/create/tokens',
  },
  cloudflare: {
    description: 'Edge/network — DNS, Workers, KV, R2, cache purge. Scoped API token.',
    brandHex: 'F38020',
    registerAppUrl: 'https://dash.cloudflare.com/profile/api-tokens',
  },
  // ── Automation bridge ────────────────────────────────────────────────────
  zapier: {
    description: 'Bidirectional automation hub — outbound destinations + inbound triggers.',
    brandHex: 'FF4A00',
    registerAppUrl: 'https://zapier.com/app/dashboard',
  },
});

// The full catalog: LLM kinds from the single descriptor (feLlmMetaEntries) +
// the hand-authored non-LLM block. Cast to the complete Record because the
// descriptor spread erases per-key completeness — the llm-descriptor-consistency
// test asserts at runtime that every ConnectorKind has a meta entry.
export const CONNECTOR_META = Object.freeze({
  ...feLlmMetaEntries(),
  ...NON_LLM_META,
}) as Readonly<Record<ConnectorKind, ConnectorMeta>>;

export function getConnectorMeta(kind: ConnectorKind): ConnectorMeta {
  return CONNECTOR_META[kind];
}

/** The connection methods to offer for a catalog entry, gated by what the
 *  backend actually supports (`authModes`). Connectors that declare `methods`
 *  in CONNECTOR_META use those (filtered); the rest get a default derived from
 *  their authModes so single-method connectors stay one-click. The result
 *  drives the card: 1 method ⇒ connect directly, >1 ⇒ open the chooser sheet. */
export function connectMethodsFor(entry: { kind: ConnectorKind; authModes: readonly AuthMode[] }): ConnectMethod[] {
  const declared = CONNECTOR_META[entry.kind]?.methods;
  const candidates: readonly ConnectMethod[] = declared ?? defaultMethods(entry.authModes);
  return candidates.filter((m) => entry.authModes.includes(m.setup));
}

/** Default methods for connectors without an explicit declaration — one per
 *  connectable AuthMode, friendlier-but-generic copy. Covers the long tail
 *  (Stripe/Slack/GitHub/financial/…) that has a single obvious path. */
function defaultMethods(authModes: readonly AuthMode[]): ConnectMethod[] {
  const out: ConnectMethod[] = [];
  if (authModes.includes('oauth')) {
    out.push({ setup: 'oauth', label: 'Sign in to connect', audience: 'individual', blurb: 'Authorize through the provider’s login.' });
  }
  if (authModes.includes('api_key')) {
    out.push({ setup: 'api_key', label: 'Connect with an API key', audience: 'individual', blurb: 'Paste a key or token from the provider.' });
  }
  return out;
}
