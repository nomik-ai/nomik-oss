// Shared per-kind paste-form catalog for the api_key connection flow.
//
// One source of truth for every paste-style connector — consumed by both
// console-web's IntegrationsIndex modal AND workspace-web's chat-inline
// modal (the one that opens when a `card.connect` cta with mode === 'api_key'
// is clicked). Keeping the per-kind field list here means a new api_key
// connector lands once + appears in both surfaces simultaneously.
//
// This file is pure config + types — no React, no HTTP, no UI primitives.
// Each app supplies its own modal chrome (Dialog vs Card) and its own
// HTTP client; the wire body is identical: { authMode: 'api_key', payload }.

import { feLlmPasteEntries } from './llmProviders'

export interface PasteField {
  /** Field key in the wire payload (e.g. `apiKey`, `accountSid`). */
  name: string;
  /** Form label shown above the input. */
  label: string;
  /** HTML input type. 'password' obscures secrets; 'text' is for non-secret
   *  identifiers (Twilio Account SID, WhatsApp phone_number_id, env). */
  type: 'password' | 'text';
  placeholder?: string;
  /** Per-field hint surfaced under the input. */
  help?: string;
  /** When true the submit guard doesn't require this field (e.g. the api key
   *  for a self-hosted/local LLM server that needs none). */
  optional?: boolean;
}

export interface KindConfig {
  displayName: string;
  /** One-line summary rendered at the top of the modal. */
  intro: string;
  /** Provider console link the user opens to generate the secret. */
  consoleUrl: string;
  /** Visible label for the console link. */
  consoleLabel: string;
  fields: ReadonlyArray<PasteField>;
}

/** The api_key paste catalog. Keyed by connector `kind` (lowercase, matches
 *  the backend connector registry + `card.connect`'s `connector` field).
 *  Add a new row when a new api_key-capable connector ships — paired with
 *  a marketplace validator + a registry entry on workspaces-api. */
export const KIND_DETAILS: Readonly<Record<string, KindConfig>> = {
  // ── LLM providers — derived from the single LLM descriptor so a new provider
  //    is one row there, not a hand-edited paste entry here. ────────────────────
  ...feLlmPasteEntries(),
  twilio: {
    displayName: 'Twilio',
    intro: "Paste your Account SID and Auth Token from the Twilio Console's dashboard.",
    consoleUrl: 'https://console.twilio.com/',
    consoleLabel: 'Twilio Console',
    fields: [
      { name: 'accountSid', label: 'Account SID', type: 'text', placeholder: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', help: 'Starts with `AC` followed by 32 hex characters.' },
      { name: 'authToken', label: 'Auth Token', type: 'password', placeholder: 'your-auth-token', help: 'Rotate from the Twilio Console if this token has been used elsewhere.' },
    ],
  },
  vapi: {
    displayName: 'Vapi',
    intro: 'Create a public or private API key from the Vapi Dashboard.',
    consoleUrl: 'https://dashboard.vapi.ai/api-keys',
    consoleLabel: 'Vapi Dashboard',
    fields: [
      { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'your-vapi-bearer-token' },
    ],
  },
  whatsapp: {
    displayName: 'WhatsApp Business',
    intro: 'Paste an access token from Meta plus your WABA phone number ID. (Embedded Signup OAuth is preferred — use that if available.)',
    consoleUrl: 'https://developers.facebook.com/docs/whatsapp/cloud-api/get-started',
    consoleLabel: 'Meta Developer Console',
    fields: [
      { name: 'accessToken', label: 'Access token', type: 'password', placeholder: 'EAAxxx…', help: 'System-user or permanent token with whatsapp_business_messaging.' },
      { name: 'phoneNumberId', label: 'Phone number ID', type: 'text', placeholder: '1234567890123456', help: 'Numeric ID from your WABA → Phone numbers tab.' },
    ],
  },
  // ── Financial — Phase B api_key kinds ────────────────────────────────────
  qonto: {
    displayName: 'Qonto',
    intro: 'Generate an API key in Qonto → Settings → API. The auth header is sent as <login>:<secret_key> (NOT HTTP Basic).',
    consoleUrl: 'https://app.qonto.com/settings/api',
    consoleLabel: 'Qonto API Settings',
    fields: [
      { name: 'login', label: 'Organization slug (login)', type: 'text', placeholder: 'acme-org-1', help: 'The slug of your Qonto organization.' },
      { name: 'secretKey', label: 'Secret key', type: 'password', placeholder: 'sk_live_…', help: 'Secret half of the Qonto API key pair.' },
    ],
  },
  wise: {
    displayName: 'Wise',
    intro: 'Generate a Wise API token in Settings → API Tokens. The optional profile id pins this binding to one profile (otherwise actions must supply it).',
    consoleUrl: 'https://wise.com/settings/api-tokens',
    consoleLabel: 'Wise API Settings',
    fields: [
      { name: 'token', label: 'API token', type: 'password', placeholder: 'wise_live_…' },
      { name: 'profileId', label: 'Default profile id (optional)', type: 'text', placeholder: '12345678', help: 'Numeric Wise profile id — use list_profiles after connecting to discover.' },
      { name: 'env', label: 'Environment', type: 'text', placeholder: 'production | sandbox' },
    ],
  },
  mercury: {
    displayName: 'Mercury',
    intro: 'Generate an API token in Mercury → Settings → API. Bearer-auth on every call.',
    consoleUrl: 'https://app.mercury.com/settings/tokens',
    consoleLabel: 'Mercury API Settings',
    fields: [
      { name: 'token', label: 'API token', type: 'password', placeholder: 'secret-token:…' },
    ],
  },
  plaid: {
    displayName: 'Plaid',
    intro: 'Paste your Plaid client_id + secret from Dashboard → Team Settings → Keys. env routes between sandbox / development / production.',
    consoleUrl: 'https://dashboard.plaid.com/team/keys',
    consoleLabel: 'Plaid Dashboard',
    fields: [
      { name: 'clientId', label: 'Client ID', type: 'text', placeholder: '5e…' },
      { name: 'secret', label: 'Secret', type: 'password', placeholder: 'sandbox / development / production secret' },
      { name: 'env', label: 'Environment', type: 'text', placeholder: 'sandbox | development | production' },
      { name: 'access_token', label: 'Default Item access_token (optional)', type: 'password', placeholder: 'access-sandbox-…', help: 'Pin this binding to a single Plaid Item; otherwise actions accept per-call access_token.' },
    ],
  },
  gocardless: {
    displayName: 'GoCardless',
    intro: 'Generate an access token in GoCardless → Developers → Access tokens.',
    consoleUrl: 'https://manage.gocardless.com/developers/access-tokens',
    consoleLabel: 'GoCardless Developer Settings',
    fields: [
      { name: 'token', label: 'Access token', type: 'password', placeholder: 'live_…' },
      { name: 'env', label: 'Environment', type: 'text', placeholder: 'live | sandbox' },
    ],
  },
  lemon_squeezy: {
    displayName: 'Lemon Squeezy',
    intro: 'Generate an API key in Settings → API.',
    consoleUrl: 'https://app.lemonsqueezy.com/settings/api',
    consoleLabel: 'Lemon Squeezy API Settings',
    fields: [
      { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'eyJ0eXAiOiJKV1Q…' },
    ],
  },
  paddle: {
    displayName: 'Paddle',
    intro: 'Generate an API key in Paddle → Developer tools → Authentication. env routes to sandbox-api.paddle.com when set to sandbox.',
    consoleUrl: 'https://vendors.paddle.com/authentication',
    consoleLabel: 'Paddle Authentication',
    fields: [
      { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'pdl_live_…' },
      { name: 'env', label: 'Environment', type: 'text', placeholder: 'production | sandbox' },
    ],
  },
  // ── Developer / no-code data platforms ───────────────────────────────────
  supabase: {
    displayName: 'Supabase',
    intro: 'Paste your project URL + service_role key from Project Settings → API. ⚠️ service_role bypasses RLS — operator surface only.',
    consoleUrl: 'https://supabase.com/dashboard/project/_/settings/api',
    consoleLabel: 'Supabase Project Settings',
    fields: [
      { name: 'url', label: 'Project URL', type: 'text', placeholder: 'https://<ref>.supabase.co' },
      { name: 'serviceRoleKey', label: 'service_role key', type: 'password', placeholder: 'eyJhbGc…', help: 'Bypass-RLS admin key. Anon key will NOT work here.' },
    ],
  },
  airtable: {
    displayName: 'Airtable',
    intro: 'Create a Personal Access Token (PAT) in https://airtable.com/create/tokens with the bases + scopes you want the agent to touch.',
    consoleUrl: 'https://airtable.com/create/tokens',
    consoleLabel: 'Airtable Tokens',
    fields: [
      { name: 'apiKey', label: 'Personal Access Token', type: 'password', placeholder: 'pat…' },
      { name: 'baseId', label: 'Default base id (optional)', type: 'text', placeholder: 'app…', help: 'Pin actions to one base; otherwise actions accept per-call base_id.' },
    ],
  },
  cloudflare: {
    displayName: 'Cloudflare',
    intro: 'Generate a scoped API token in My Profile → API Tokens. Optional account_id + zone_id default for DNS / Workers actions.',
    consoleUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    consoleLabel: 'Cloudflare API Tokens',
    fields: [
      { name: 'apiToken', label: 'API token', type: 'password', placeholder: 'cf_… (scoped)' },
      { name: 'accountId', label: 'Default account id (optional)', type: 'text', placeholder: '32-char hex', help: 'Required for Workers / KV actions if not provided per-call.' },
      { name: 'zoneId', label: 'Default zone id (optional)', type: 'text', placeholder: '32-char hex', help: 'Required for DNS / cache actions if not provided per-call.' },
    ],
  },
  // ── Automation bridge ────────────────────────────────────────────────────
  zapier: {
    displayName: 'Zapier',
    intro: 'Paste your destination JSON + optional signing secret. destinations is the list of Zapier-hook URLs the agent can fan out to. ⚠️ URLs are themselves secrets — keep this binding workspace-scoped.',
    consoleUrl: 'https://zapier.com/app/dashboard',
    consoleLabel: 'Zapier Dashboard',
    fields: [
      { name: 'destinations', label: 'Destinations (JSON)', type: 'text', placeholder: '[{"id":"sales","label":"Sales Alerts","url":"https://hooks.zapier.com/hooks/catch/1/abc"}]', help: 'Array of { id, label, url }. JSON.parse\'d server-side.' },
      { name: 'signing_secret', label: 'Inbound signing secret (optional)', type: 'password', placeholder: '32+ char HMAC secret', help: 'Used by POST /v1/webhooks/zapier to verify inbound payloads (Phase E).' },
    ],
  },
  // ── WS5 G5 — BYO speech providers (single api_key each) ──────────────────
  deepgram: {
    displayName: 'Deepgram',
    intro: 'Speech-to-text for voice calls. Create an API key in the Deepgram Console.',
    consoleUrl: 'https://console.deepgram.com/',
    consoleLabel: 'Deepgram Console',
    fields: [
      { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'your-deepgram-key' },
    ],
  },
  cartesia: {
    displayName: 'Cartesia',
    intro: 'Text-to-speech for voice calls. Create an API key in the Cartesia dashboard.',
    consoleUrl: 'https://play.cartesia.ai/keys',
    consoleLabel: 'Cartesia Dashboard',
    fields: [
      { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'sk_car_…' },
    ],
  },
};

/** Lookup helper — returns undefined for kinds without an api_key paste flow
 *  (OAuth-only providers, WIF kinds). Callers should surface a clean message
 *  rather than render an empty form when this returns undefined. */
export function getPasteConfig(kind: string): KindConfig | undefined {
  return KIND_DETAILS[kind];
}
