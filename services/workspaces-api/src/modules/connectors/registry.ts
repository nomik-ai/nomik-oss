// WS4 Phase 1 — connector registry (typed map of supported integrations).
//
// One row per supported `Connector`. The map keys on `ConnectorKind` (typed
// union from types.ts), so adding a new integration is a compile-time prompt
// to also extend CONNECTOR_KINDS.
//
// Phase 1 scaffolds three (Stripe / Slack / GitHub) — picked because they
// cover the three main flow shapes the v1 spec calls out:
//   - Stripe   — webhooks → threshold class (the "payment_failed → dunning"
//                example in WS4 §2.4) + API-key fallback for environments
//                without Stripe OAuth.
//   - Slack    — OAuth + scopes for posting messages / DMs (WS5 channel
//                substrate per WS4 §7.7a; foundation here).
//   - GitHub   — OAuth + scopes for issues/PRs/checks (Nomik-creatable
//                automations: "issue labeled urgent → mention Ops agent").
//
// All three are inert at Phase 1 — the registry stores their metadata so the
// OAuth start route can compose the authorize URL + the API can list them.
// Live action brokers + signature verification land in Phase 2.

import type { Connector, ConnectorKind } from './types';
import { dynamicEnv } from '../../infrastructure/config/environment';
import { anthropic, openai, google, deepseek, buildLlmConnector, LLM_PROVIDER_KINDS } from './llm';
import { MARKETPLACE_CONNECTORS } from './marketplace/descriptors';
import { githubActions } from './adapters/github/actions';
import { slackActions } from './adapters/slack/actions';
import { stripeActions } from './adapters/stripe/actions';
import { hubspotActions } from './adapters/hubspot/actions';
import { notionActions } from './adapters/notion/actions';
import { linearActions } from './adapters/linear/actions';
import { intercomActions } from './adapters/intercom/actions';
import { twilioActions } from './adapters/twilio/actions';
import { vapiActions } from './adapters/vapi/actions';
import { whatsappActions } from './adapters/whatsapp/actions';
import { livekitVoiceActions } from './adapters/livekit_voice/actions';
import { googleWorkspaceActions } from './adapters/google_workspace/actions';
// Side-effect: registers the (google_workspace, google_dwd) credential deriver.
import './adapters/google_workspace/dwdSetup';
import { salesforceActions } from './adapters/salesforce/actions';
import { jiraActions } from './adapters/jira/actions';
import { zendeskActions } from './adapters/zendesk/actions';
import { qontoActions } from './adapters/qonto/actions';
import { revolutActions } from './adapters/revolut/actions';
import { wiseActions } from './adapters/wise/actions';
import { mercuryActions } from './adapters/mercury/actions';
import { quickbooksActions } from './adapters/quickbooks/actions';
import { brexActions } from './adapters/brex/actions';
import { rampActions } from './adapters/ramp/actions';
import { plaidActions } from './adapters/plaid/actions';
import { gocardlessActions } from './adapters/gocardless/actions';
import { lemonSqueezyActions } from './adapters/lemon_squeezy/actions';
import { paddleActions } from './adapters/paddle/actions';
import { supabaseActions } from './adapters/supabase/actions';
import { airtableActions } from './adapters/airtable/actions';
import { cloudflareActions } from './adapters/cloudflare/actions';
import { zapierActions } from './adapters/zapier/actions';

const stripe: Connector = {
  kind: 'stripe',
  displayName: 'Stripe',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://connect.stripe.com/oauth/authorize',
    tokenUrl: 'https://connect.stripe.com/oauth/token',
    // `read_write` is Stripe Connect's broadest dev scope; production setups
    // typically narrow to per-product scopes — we keep the union small.
    scopes: ['read_write'],
    clientIdEnv: 'STRIPE_OAUTH_CLIENT_ID',
    clientSecretEnv: 'STRIPE_OAUTH_CLIENT_SECRET',
  },
  // Stripe emits revenue / charge / payment events that route as threshold
  // (cost/billing) by class. Non-revenue events (customer.created etc.) are
  // routine; Phase 2's classifier per-event maps them.
  emits: ['threshold', 'routine'],
  actions: stripeActions,
};

const slack: Connector = {
  kind: 'slack',
  displayName: 'Slack',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    // Minimum useful scope set for v1: post to a channel + DM a user + read
    // channel + user identity. Add more per-feature as Slack actions grow.
    scopes: ['chat:write', 'im:write', 'channels:read', 'users:read'],
    clientIdEnv: 'SLACK_OAUTH_CLIENT_ID',
    clientSecretEnv: 'SLACK_OAUTH_CLIENT_SECRET',
  },
  // Slack events are usually @mention-class (a human pinged an agent) or
  // routine (channel chatter). Approval/threshold come from chat actions later.
  emits: ['mention', 'routine'],
  actions: slackActions,
};

const github: Connector = {
  kind: 'github',
  displayName: 'GitHub',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    // `repo` is broad — Phase 2 narrows to per-action fine-grained PATs where
    // possible. `read:org` is required for org-level webhooks.
    scopes: ['repo', 'read:org'],
    clientIdEnv: 'GITHUB_OAUTH_CLIENT_ID',
    clientSecretEnv: 'GITHUB_OAUTH_CLIENT_SECRET',
  },
  // PR opened / issue labeled / check_run → mention or threshold (CI red).
  emits: ['mention', 'threshold', 'routine'],
  actions: githubActions,
};

// ── WS-CONNECTORS-MARKETPLACE: CRM / productivity / dev-tools / support (8) ────
// Per docs/specs/WS-CONNECTORS-MARKETPLACE.md §2. v1 registers the connectors
// with OAuth config + emits classes; per-connector Actions + Widgets are the
// P7 commit (action handlers live next to the connector definition; widgets
// flow through the @nomik/widgets renderer on the chat surface).
//
// Webhook surfaces (signature verifiers + classifiers) are explicitly v2 per
// §Scope — the adapters/ subfolder holds them when they ship. v1 covers the
// OAuth handshake + the catalog surface so the chat-driven connect flow has
// real connectors to suggest.

const hubspot: Connector = {
  kind: 'hubspot',
  displayName: 'HubSpot',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
    tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
    // CRM v3 scope minimum for the v1 actions (find_contact + update_deal_stage).
    // HubSpot's scope catalog is fine-grained — this is the smallest set that
    // lets agents read contacts + update deals; per WS4 least-privilege.
    scopes: [
      'crm.objects.contacts.read',
      'crm.objects.contacts.write',
      'crm.objects.deals.read',
      'crm.objects.deals.write',
    ],
    clientIdEnv: 'HUBSPOT_OAUTH_CLIENT_ID',
    clientSecretEnv: 'HUBSPOT_OAUTH_CLIENT_SECRET',
  },
  // Contact created / deal stage moved → routine; high-value-deal-closed events
  // map to threshold (revenue threshold class). HubSpot webhooks are v2.
  emits: ['routine', 'mention'],
  actions: hubspotActions,
};

const notion: Connector = {
  kind: 'notion',
  displayName: 'Notion',
  // BROWSER-CONTROL: api_key = a Notion INTERNAL integration token (the browser
  // auto-provisioning mints one by driving the Developers dashboard; it can also be
  // pasted). OAuth remains the hosted-grant path. Marketplace-validated on write.
  authModes: ['oauth', 'api_key'],
  oauth: {
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    // Notion's OAuth grants workspace-wide access — there is no narrower scope
    // surface (the operator picks which pages/databases are accessible at
    // grant time). The connector card surfaces this trade-off explicitly.
    scopes: [],
    clientIdEnv: 'NOTION_OAUTH_CLIENT_ID',
    clientSecretEnv: 'NOTION_OAUTH_CLIENT_SECRET',
  },
  emits: ['routine'],
  actions: notionActions,
};

const linear: Connector = {
  kind: 'linear',
  displayName: 'Linear',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://linear.app/oauth/authorize',
    tokenUrl: 'https://api.linear.app/oauth/token',
    // `read` + `write` are the Linear-side scope keywords; `issues:create` is
    // a narrower addition that lets agents file new issues without needing
    // broader write. The v1 actions (create_issue / update_status / search)
    // need exactly this set.
    scopes: ['read', 'write', 'issues:create'],
    clientIdEnv: 'LINEAR_OAUTH_CLIENT_ID',
    clientSecretEnv: 'LINEAR_OAUTH_CLIENT_SECRET',
  },
  // Issue assigned to an agent → mention; status change → routine.
  emits: ['mention', 'routine'],
  actions: linearActions,
};

const googleWorkspace: Connector = {
  kind: 'google_workspace',
  displayName: 'Google Workspace',
  // 'oauth' = per-user (one person consents); 'google_dwd' = company-wide
  // domain-wide delegation (a super-admin authorizes one service account to
  // impersonate users org-wide). Both can be active at once (unique index is
  // (workspace_id, kind, auth_mode)). See google_workspace/dwdSetup.ts.
  authModes: ['oauth', 'google_dwd'],
  oauth: {
    // Google's standard OAuth 2.0 endpoints. The Gmail/Drive/Calendar surfaces
    // share one OAuth grant for v1 (composite kind — see spec §Open Q-1).
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // The capability cap for the full SDK passthrough (gmail_api/drive_api/
    // calendar_api). A method needing a scope outside this set fails at Google:
    //   - gmail.send + gmail.modify  → read/send/label/draft/thread mutations
    //   - drive                      → full file + permission + comment surface
    //   - calendar                   → events/calendars/acl/freebusy
    scopes: [
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/drive',
      'https://www.googleapis.com/auth/calendar',
      // OIDC scopes — make Google return an id_token carrying the `hd`
      // (hosted-domain) claim so the callback can label the binding as a
      // Workspace org vs a personal Gmail account (ConnectorsController.describeGoogleAccount).
      'openid',
      'email',
    ],
    clientIdEnv: 'GOOGLE_WORKSPACE_OAUTH_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
    // Google access tokens live ~1h. Request offline access so the grant also
    // returns a long-lived refresh token — the fleet keeps acting 24/7 without
    // a human re-authenticating (renewed by oauthRefresh.ensureFreshOAuthCredential).
    offline: true,
    // CONTEXT-GENESIS §7.1 — the staged onboarding read grant. The Genesis sweep asks for
    // `metadata` first (headers only — the <10s reveal reads ZERO bodies), then escalates to
    // `readonly` ONLY after the reveal, when the value is visible. Distinct from the `scopes`
    // above (the full read/write connector grant) — the sweep is read-only by construction.
    scopeStages: {
      metadata: ['https://www.googleapis.com/auth/gmail.metadata', 'openid', 'email'],
      readonly: ['https://www.googleapis.com/auth/gmail.readonly', 'openid', 'email'],
      full: [
        'https://www.googleapis.com/auth/gmail.send',
        'https://www.googleapis.com/auth/gmail.modify',
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/calendar',
        'openid',
        'email',
      ],
    },
  },
  // Inbound email mentioning the operator → mention; calendar invites → routine.
  emits: ['mention', 'routine'],
  actions: googleWorkspaceActions,
  // CONNECTOR-PLANE-V2 §4 — gmail_api is the inbox-read/send action invoked on the majority
  // of sessions where Google Workspace is bound; promote it to a top-level eager tool so the
  // model doesn't pay an extra connector_actions discovery hop on every email turn. drive_api
  // + calendar_api stay umbrella-only (lower hit rate).
  eagerActions: ['gmail_api'],
};

const salesforce: Connector = {
  kind: 'salesforce',
  displayName: 'Salesforce',
  authModes: ['oauth'],
  oauth: {
    // login.salesforce.com is the v1 default (production + standard orgs);
    // sandbox + custom-domain orgs require a per-org `domain` field that
    // lands in phase 2 (spec §12 Risk-5).
    authorizeUrl: 'https://login.salesforce.com/services/oauth2/authorize',
    tokenUrl: 'https://login.salesforce.com/services/oauth2/token',
    // `api` is SF's everything-scope (intentional — SF's permission model is
    // profile-based, not scope-based). `refresh_token` is required for the
    // long-lived refresh path; `offline_access` aliases the same on some
    // tenants — we ship `refresh_token` per SF docs current as of 2026-05.
    scopes: ['api', 'refresh_token'],
    clientIdEnv: 'SALESFORCE_OAUTH_CLIENT_ID',
    clientSecretEnv: 'SALESFORCE_OAUTH_CLIENT_SECRET',
  },
  // Opportunity stage changed / closed-won → threshold (revenue impact);
  // most other CRM activity is routine.
  emits: ['routine', 'threshold'],
  actions: salesforceActions,
};

const jira: Connector = {
  kind: 'jira',
  displayName: 'Jira',
  authModes: ['oauth'],
  oauth: {
    // Atlassian's unified OAuth 2.0 (3LO) — same endpoints across Jira /
    // Confluence; the scopes pick the product surface.
    authorizeUrl: 'https://auth.atlassian.com/authorize',
    tokenUrl: 'https://auth.atlassian.com/oauth/token',
    scopes: [
      'read:jira-work',
      'write:jira-work',
      'read:jira-user',
      'offline_access',
    ],
    clientIdEnv: 'JIRA_OAUTH_CLIENT_ID',
    clientSecretEnv: 'JIRA_OAUTH_CLIENT_SECRET',
  },
  // Issue assigned / mentioned → mention; transition events → routine.
  emits: ['mention', 'routine'],
  actions: jiraActions,
};

const intercom: Connector = {
  kind: 'intercom',
  displayName: 'Intercom',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://app.intercom.com/oauth',
    tokenUrl: 'https://api.intercom.io/auth/eagle/token',
    // Intercom OAuth grants workspace-wide access (same as Notion — no narrow
    // scopes). The card surface flags this to the operator at connect time.
    scopes: [],
    clientIdEnv: 'INTERCOM_OAUTH_CLIENT_ID',
    clientSecretEnv: 'INTERCOM_OAUTH_CLIENT_SECRET',
  },
  // Inbound user message → mention; conversation closed → routine.
  emits: ['mention', 'routine'],
  actions: intercomActions,
};

const zendesk: Connector = {
  kind: 'zendesk',
  displayName: 'Zendesk',
  authModes: ['oauth'],
  oauth: {
    // Zendesk OAuth lives under the customer's subdomain
    // (https://<subdomain>.zendesk.com/oauth/authorizations/new). v1 uses a
    // catch-all `{subdomain}` placeholder that the OAuth-start route fills in
    // from the binding payload. Per-subdomain authorize URLs need wiring at
    // the controller — that's a v1 follow-up (spec §12 Open Q for zendesk).
    authorizeUrl: 'https://{subdomain}.zendesk.com/oauth/authorizations/new',
    tokenUrl: 'https://{subdomain}.zendesk.com/oauth/tokens',
    scopes: ['tickets:read', 'tickets:write', 'users:read'],
    clientIdEnv: 'ZENDESK_OAUTH_CLIENT_ID',
    clientSecretEnv: 'ZENDESK_OAUTH_CLIENT_SECRET',
  },
  // New ticket / urgent ticket → mention; ticket-solved → routine.
  emits: ['mention', 'routine'],
  actions: zendeskActions,
};

// ── WS-CONNECTORS-MARKETPLACE: Omnichannel messaging / voice (3) ───────────────
// Per the operator's 2026-05-24 addition to the catalog. WhatsApp covers
// asynchronous messaging at scale; Twilio is the programmable CPaaS for
// SMS + voice in/out; Vapi is the AI-native conversational voice agent
// ($500M valuation, Amazon Ring's choice — the 2026 best-in-class for
// LLM-driven inbound/outbound calls).

const whatsapp: Connector = {
  kind: 'whatsapp',
  displayName: 'WhatsApp',
  // Meta's Embedded Signup is the canonical OAuth flow for letting the
  // operator connect their WhatsApp Business Account; api_key (a permanent
  // access token from Meta or a BSP) is the fallback for users who already
  // have one. Per spec §12 Risk-6, both paths ship in v1 — OAuth is the
  // default-default; the paste fallback is documented for users without
  // Embedded-Signup access (BSP customers).
  authModes: ['oauth', 'api_key'],
  oauth: {
    // Embedded Signup is OAuth-shaped on Facebook's dialog endpoint with
    // WhatsApp Business scopes. The flow returns a long-lived system-user
    // access token the runtime stores in the vault.
    authorizeUrl: 'https://www.facebook.com/v18.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v18.0/oauth/access_token',
    scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
    clientIdEnv: 'WHATSAPP_OAUTH_CLIENT_ID',
    clientSecretEnv: 'WHATSAPP_OAUTH_CLIENT_SECRET',
  },
  // Inbound message → mention; delivery status / template approval →
  // routine; template rejection / account-alert / quality drop → threshold.
  emits: ['mention', 'routine', 'threshold'],
  actions: whatsappActions,
};

const twilio: Connector = {
  kind: 'twilio',
  displayName: 'Twilio',
  // Twilio uses Account SID + Auth Token (a static credential pair) — not
  // OAuth. The api_key mode here covers both fields via a typed payload
  // schema at the connection-create route. Per spec §12 Risk-7.
  authModes: ['api_key'],
  // No oauth config — api_key flow goes through the paste modal.
  // Inbound calls + inbound SMS map to mention; delivery-status webhooks are
  // routine. Webhook receiver is v2.
  emits: ['mention', 'routine'],
  actions: twilioActions,
};

const vapi: Connector = {
  kind: 'vapi',
  displayName: 'Vapi',
  // Vapi uses bearer-token auth — single api_key, no OAuth surface.
  // The token grants full API access; v1 ships outbound-call create + list
  // + transcribe. Inbound-call webhook is v2.
  authModes: ['api_key'],
  // Call-completed / call-transferred → routine; a transcript with an
  // operator-mention keyword would be a phase-2 mention emission once the
  // transcribe webhook lands.
  emits: ['routine'],
  actions: vapiActions,
};

const livekitVoice: Connector = {
  kind: 'livekit_voice',
  displayName: 'LiveKit Voice',
  // LiveKit telephony + SFU. Credentials = API key + secret (api_key mode);
  // the secret also signs inbound webhooks (verifyLiveKitSignature).
  authModes: ['api_key'],
  // room_started / participant_joined → mention (a new call/presence); other
  // lifecycle events (room_finished, participant_left) → routine.
  emits: ['mention', 'routine'],
  // PR1 has no agent-callable actions — the voice surface is the dedicated
  // modules/voice/ HTTP module + inbound webhook. PR2 adds room actions.
  actions: livekitVoiceActions,
};

// WS5 G5 — BYO speech providers. Pure credential holders: a workspace pastes its own Deepgram (STT)
// / Cartesia (TTS) key and the voice-worker resolves it per session via the s2s resolver (else the
// managed env key). No webhooks (emits: []) and no agent-callable actions — the key is consumed by
// the voice pipeline, not by a rule/action.
const deepgram: Connector = {
  kind: 'deepgram',
  displayName: 'Deepgram',
  authModes: ['api_key'],
  emits: [],
};
const cartesia: Connector = {
  kind: 'cartesia',
  displayName: 'Cartesia',
  authModes: ['api_key'],
  emits: [],
};

// ── WS-CONNECTORS-NEXT-SESSION-HANDOFF §6A: Financial connectors (10) ─────────
// Banking + payments + MoR billing. Action handlers land in commits 7-9 of
// Phase B; this commit (#6) registers the catalog metadata only so the
// connect flow + OAuth-start route already work end-to-end.

const qonto: Connector = {
  kind: 'qonto',
  displayName: 'Qonto',
  // Qonto's public API auth is { login, secret_key } sent as a single
  // `Authorization: <login>:<secret_key>` header — api_key shape in our
  // taxonomy. Qonto ALSO publishes an OAuth 2.0 authorization-code flow at
  // oauth.qonto.com (authorize + token endpoints; PSD2-scoped) — see
  // docs.qonto.com/get-started/business-api/authentication/oauth/oauth-flow.
  // Not yet wired as a second authMode: needs an OAuth app registration on
  // developers.qonto.com + scope mapping (organization.read, payment.write,
  // …). Tracked as a Qonto-OAuth follow-up.
  authModes: ['api_key'],
  emits: ['threshold', 'routine'],
  actions: qontoActions,
};

const revolut: Connector = {
  kind: 'revolut',
  displayName: 'Revolut Business',
  authModes: ['oauth'],
  oauth: {
    // Revolut Business uses OAuth 2.0 client-credentials with JWT bearer
    // assertion for client auth. For v1 we wire the standard authorize +
    // token endpoints; the client-assertion-JWT flow lands with the OAuth
    // hook (handoff §9).
    authorizeUrl: 'https://business.revolut.com/app-confirm',
    tokenUrl: 'https://b2b.revolut.com/api/1.0/auth/token',
    scopes: ['READ', 'WRITE'],
    clientIdEnv: 'REVOLUT_OAUTH_CLIENT_ID',
    clientSecretEnv: 'REVOLUT_OAUTH_CLIENT_SECRET',
  },
  emits: ['threshold', 'routine'],
  actions: revolutActions,
};

const wise: Connector = {
  kind: 'wise',
  displayName: 'Wise',
  // Wise API token (Personal Settings → API Tokens) + a per-token profile
  // id. Both go in the binding's vault payload.
  authModes: ['api_key'],
  emits: ['threshold', 'routine'],
  actions: wiseActions,
};

const mercury: Connector = {
  kind: 'mercury',
  displayName: 'Mercury',
  // Single API token from Mercury Settings → API. Bearer-auth on every call.
  authModes: ['api_key'],
  emits: ['threshold', 'routine'],
  actions: mercuryActions,
};

// QuickBooks Online — accounting (invoices / customers / P&L / payments). OAuth2;
// the company (realm) id is captured at connect time and scopes every REST call.
const quickbooks: Connector = {
  kind: 'quickbooks',
  displayName: 'QuickBooks',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://appcenter.intuit.com/connect/oauth2',
    tokenUrl: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    scopes: ['com.intuit.quickbooks.accounting'],
    clientIdEnv: 'QUICKBOOKS_OAUTH_CLIENT_ID',
    clientSecretEnv: 'QUICKBOOKS_OAUTH_CLIENT_SECRET',
  },
  emits: ['threshold', 'routine'],
  actions: quickbooksActions,
};

const brex: Connector = {
  kind: 'brex',
  displayName: 'Brex',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://accounts.brex.com/oauth2/auth',
    tokenUrl: 'https://accounts.brex.com/oauth2/token',
    scopes: ['cards:read', 'transactions:read', 'users:read'],
    clientIdEnv: 'BREX_OAUTH_CLIENT_ID',
    clientSecretEnv: 'BREX_OAUTH_CLIENT_SECRET',
  },
  emits: ['threshold', 'routine'],
  actions: brexActions,
};

const ramp: Connector = {
  kind: 'ramp',
  displayName: 'Ramp',
  authModes: ['oauth'],
  oauth: {
    authorizeUrl: 'https://app.ramp.com/v1/authorize',
    tokenUrl: 'https://api.ramp.com/developer/v1/token',
    scopes: ['transactions:read', 'cards:read', 'cards:write', 'users:read', 'bills:read'],
    clientIdEnv: 'RAMP_OAUTH_CLIENT_ID',
    clientSecretEnv: 'RAMP_OAUTH_CLIENT_SECRET',
  },
  emits: ['threshold', 'routine'],
  actions: rampActions,
};

const plaid: Connector = {
  kind: 'plaid',
  displayName: 'Plaid',
  // Plaid uses { client_id, secret, access_token } per Item. The vault
  // payload stores all three; the access_token is per bank connection
  // (Plaid "Item"). Multi-Item workspaces hold a list of access tokens.
  authModes: ['api_key'],
  emits: ['routine'],
  actions: plaidActions,
};

const gocardless: Connector = {
  kind: 'gocardless',
  displayName: 'GoCardless',
  // GoCardless API access token (Settings → Developers). Bearer-auth.
  authModes: ['api_key'],
  emits: ['threshold', 'routine'],
  actions: gocardlessActions,
};

const lemonSqueezy: Connector = {
  kind: 'lemon_squeezy',
  displayName: 'Lemon Squeezy',
  // Single API key (Settings → API). Bearer-auth.
  authModes: ['api_key'],
  emits: ['threshold', 'routine'],
  actions: lemonSqueezyActions,
};

const paddle: Connector = {
  kind: 'paddle',
  displayName: 'Paddle',
  // Paddle Billing v2: API key (vendor_id baked into the key prefix, so
  // single field is sufficient). Bearer-auth.
  authModes: ['api_key'],
  emits: ['threshold', 'routine'],
  actions: paddleActions,
};

// ── Operator addition 2026-05-24 — developer / no-code data platforms (2) ──

const supabase: Connector = {
  kind: 'supabase',
  displayName: 'Supabase',
  // Supabase project URL + service_role key. The service_role bypasses RLS;
  // the connector is the operator's admin surface into their own project.
  authModes: ['api_key'],
  emits: ['routine', 'threshold'],
  actions: supabaseActions,
};

const airtable: Connector = {
  kind: 'airtable',
  displayName: 'Airtable',
  // Personal Access Token (PAT) + optional default base id. PAT scopes are
  // configured at token creation time on Airtable's side.
  authModes: ['api_key'],
  emits: ['mention', 'routine'],
  actions: airtableActions,
};

const cloudflare: Connector = {
  kind: 'cloudflare',
  displayName: 'Cloudflare',
  // Scoped API token from My Profile → API Tokens. Per-binding default
  // account_id + zone_id stored in the vault alongside the token.
  authModes: ['api_key'],
  emits: ['routine', 'threshold'],
  actions: cloudflareActions,
};

// ── Phase C (§6B) — automation bridge ──

const zapier: Connector = {
  kind: 'zapier',
  displayName: 'Zapier',
  // No live-call validator — zapier creds are { destinations: [{id,label,url}],
  // signing_secret? } where the URLs are themselves the auth secret. The
  // paste flow validates JSON structure only.
  authModes: ['api_key'],
  // Inbound zapier hits → mention (when targeted) or routine (broadcast).
  emits: ['mention', 'routine'],
  actions: zapierActions,
};

// The registry. Frozen so an accidental runtime mutation is a TypeError, not a
// silent state corruption (the catalog is meant to be immutable per process).
//
// CONNECTOR_KINDS has 28 entries:
//   - 3 WS4-Phase-1 OAuth connectors: Stripe / Slack / GitHub
//   - 4 LLM connectors: Anthropic / OpenAI / Google / DeepSeek (imported from `./llm/`)
//   - 8 marketplace SaaS connectors (WS-CONNECTORS-MARKETPLACE §2):
//     HubSpot / Notion / Linear / Google Workspace / Salesforce / Jira /
//     Intercom / Zendesk
//   - 3 omnichannel connectors (WS-CONNECTORS-MARKETPLACE §2):
//     WhatsApp / Twilio / Vapi
//   - 10 financial connectors (WS-CONNECTORS-NEXT-SESSION-HANDOFF §6A):
//     Qonto / Revolut / Wise / Mercury / Brex / Ramp / Plaid / GoCardless /
//     Lemon Squeezy / Paddle
//
// The map is `Partial<Record<…>>` because future kinds can be added without
// requiring every kind to have a definition at every point in time. Callers
// already handle `undefined` from `getConnector` (the OAuth-start path returns
// 400 'unknown-connector' on miss).
// The original 4 LLM connectors carry cost_card action handlers and are listed
// explicitly below; every OTHER descriptor kind (the top-20 presets + custom_llm)
// is a thin paste-key connector with no agent-callable actions, built here.
const ORIGINAL_LLM_KINDS = new Set(['anthropic', 'openai', 'google', 'deepseek']);
const LLM_PRESET_CONNECTORS: Partial<Record<ConnectorKind, Connector>> = {};
for (const kind of LLM_PROVIDER_KINDS) {
  if (ORIGINAL_LLM_KINDS.has(kind)) continue;
  LLM_PRESET_CONNECTORS[kind as ConnectorKind] = buildLlmConnector(kind);
}

// BROWSER-CONTROL — agent-driven browser provisioning/runtime (the no-API tail).
// No agent-callable actions yet (the broker-gated `browser` tool lands with the unit +
// broker in a later PR); the kind exists so a personal-scope `browser_session` binding
// can be created + hot-loaded. authMode 'browser_session' has no paste validator —
// bindings are created programmatically by runtime-api, so createConnection 501s it.
const browserAutomation: Connector = {
  kind: 'browser_automation',
  displayName: 'Browser Automation',
  authModes: ['browser_session'],
  emits: [],
  actions: [],
};

const REGISTRY: Readonly<Partial<Record<ConnectorKind, Connector>>> = Object.freeze({
  // WS4 Phase 1
  stripe,
  slack,
  github,
  // LLM
  anthropic,
  openai,
  google,
  deepseek,
  // Marketplace SaaS (WS-CONNECTORS-MARKETPLACE)
  hubspot,
  notion,
  linear,
  google_workspace: googleWorkspace,
  salesforce,
  jira,
  intercom,
  zendesk,
  // Omnichannel messaging / voice
  whatsapp,
  twilio,
  vapi,
  livekit_voice: livekitVoice,
  deepgram,
  cartesia,
  // Financial (WS-CONNECTORS-NEXT-SESSION-HANDOFF §6A)
  qonto,
  revolut,
  wise,
  mercury,
  brex,
  ramp,
  plaid,
  gocardless,
  lemon_squeezy: lemonSqueezy,
  paddle,
  quickbooks,
  // Developer / no-code data platforms
  supabase,
  airtable,
  cloudflare,
  // Automation bridge
  zapier,
  // Browser automation (BROWSER-CONTROL) — the no-API long tail.
  browser_automation: browserAutomation,
  // LLM presets beyond the original 4 (openrouter/groq/…/self_hosted/custom_llm)
  // — built from the LLM_PROVIDERS descriptor with no per-provider action
  // handlers (the LLM IS the engine, not an agent tool).
  ...LLM_PRESET_CONNECTORS,
  // MASS-INTEGRATION marketplace — real connectors built from descriptors
  // (marketplace/descriptors.ts) calling each provider's OFFICIAL API. One row
  // per connector; no per-connector files. See MISSING-CONNECTORS spec Part B.
  ...MARKETPLACE_CONNECTORS,
});

/** Resolve a connector by kind. Returns undefined for unknown kinds — callers
 *  surface a 400 (the kind isn't in CONNECTOR_KINDS, so it failed validation
 *  upstream and this is defensive). Also returns undefined for kinds that are
 *  in CONNECTOR_KINDS but not yet registered (LLM kinds at Phase 1A). */
export function getConnector(kind: ConnectorKind): Connector | undefined {
  // Always the REAL connector. The mock plane is now wire-level
  // (MOCK_PROVIDER_CLOUD): the simulators intercept the provider's HTTP API and
  // the REAL connector/adapter runs unchanged against them — getConnector is
  // never swapped. See docs/specs/MOCK-PROVIDER-CLOUD.md.
  return REGISTRY[kind];
}

/** List every supported connector for the catalog endpoint. Filters out kinds
 *  that are typed but not yet registered. */
export function listConnectors(): Connector[] {
  // Every kind has a real adapter now (quickbooks included), so the catalog is
  // simply the registry — no synthetic mock kinds to append.
  return Object.values(REGISTRY).filter((c): c is Connector => c !== undefined);
}

/** Is the given env-loaded OAuth pair configured for the connector? Used by
 *  the OAuth-start endpoint to 503 cleanly instead of redirecting users into a
 *  bad authorize URL. */
export function isOAuthConfigured(connector: Connector): boolean {
  if (!connector.authModes.includes('oauth') || !connector.oauth) return false;
  return Boolean(
    dynamicEnv(connector.oauth.clientIdEnv) && dynamicEnv(connector.oauth.clientSecretEnv),
  );
}
