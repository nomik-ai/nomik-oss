// WS4 Phase 1 — connector + automation types (the framework contracts).
//
// Two surfaces:
//   - `Connector`         — per-integration metadata + auth + action handlers.
//                           One per supported integration (Stripe / Slack / GitHub
//                           today; ~10 in the starter catalog per WS4 §2.2). The
//                           registry (registry.ts) is the typed map.
//   - `ConnectorBinding`  — a workspace's instance of a connector (one row in
//                           workspace.connector_binding). Holds the vault ref +
//                           status, NEVER the raw credential — per WS4 §2.3 the
//                           secret lives in @nomik/platform/vault, not Postgres.
//   - `ConnectorEvent`    — the envelope a connector emits when it receives an
//                           inbound webhook (Stripe payment_failed, GitHub PR
//                           opened, …). The trigger engine matches against
//                           `eventClass` to find automations to run.
//   - `Automation`        — a workspace's rule (one row in
//                           workspace.automation_rule). `trigger_event_class`
//                           uses the @nomik/platform/events `EventClass` union
//                           so all four routing classes (approval/mention/
//                           threshold/routine) are valid triggers.
//
// Trust boundary: zod parses every wire-shaped value (binding inputs, automation
// inserts, incoming events) at the controller / consumer edge; types are derived
// from the zod schemas so the static + runtime checks can never drift.

import { z, type ZodSchema } from 'zod';
import { EVENT_CLASSES } from '@nomik/platform/events';
import type { RiskCategory } from '@nomik/platform';

// ── Connector kinds (the catalog) ────────────────────────────────────────────
// One literal per supported integration. The registry's typed map keys on this
// so an unsupported kind is a TS error at registration AND a 400 at the API.
// Adding a new connector = add to this union + add a row to the registry.
//
// WS4 Phase 1 shipped stripe/slack/github (OAuth-only). The LLM extension adds
// anthropic/openai/google — these support multiple auth modes per kind (see
// AUTH_METHODS below) and so use Connector.authModes (plural) rather than the
// pre-existing singular field. Migration 101 widens the DB CHECK to match.
export const CONNECTOR_KINDS = [
  // WS4 Phase 1 OAuth connectors
  'stripe',
  'slack',
  'github',
  // WS-CONNECTORS-LLM-providers (D52 reshaped, D65 added 2026-05-24)
  'anthropic',
  'openai',
  'google',
  // DeepSeek — Anthropic-compatible endpoint (https://api.deepseek.com/anthropic),
  // so it rides the existing `claude` engine via an ANTHROPIC_BASE_URL override.
  // api_key only; baseURL is fixed by the connector (users never type it). On
  // activate it auto-routes the workspace's FLEET agents (runtime-api).
  'deepseek',
  // LLM-INTEGRATION-UNIFIED top-20 — openai-compatible cloud aggregators +
  // open-weight labs (engine 'codex' = priced openaiCompat via per-binding
  // baseURL), enterprise/self-hosted, and the custom escape hatch. Catalog
  // metadata is descriptor-driven (llm/providers.ts); these literals keep the
  // zod enum + DB CHECK in lock-step. Vertex folds into google's vertex_wif;
  // AWS Bedrock is deferred (needs SigV4).
  'openrouter',
  'groq',
  'cerebras',
  'together',
  'fireworks',
  'deepinfra',
  'mistral',
  'xai',
  'moonshot',
  'zai',
  'qwen',
  'perplexity',
  'azure_openai',
  'self_hosted',
  'custom_llm',
  // WS-CONNECTORS-MARKETPLACE §2 — CRM/productivity/dev-tools/support (8)
  'hubspot',
  'notion',
  'linear',
  'google_workspace',
  'salesforce',
  'jira',
  'intercom',
  'zendesk',
  // WS-CONNECTORS-MARKETPLACE §2 — Omnichannel messaging/voice (3)
  'whatsapp',
  'twilio',
  'vapi',
  // WS5 voice PR1 — LiveKit telephony + SFU (inbound webhook + room actions).
  'livekit_voice',
  // WS5 voice G5 — BYO speech providers (api_key, no webhooks/actions): the voice-worker resolves
  // a workspace's own key per session via the s2s resolver, else the managed env key.
  'deepgram',      // STT (speech-to-text)
  'cartesia',      // TTS (text-to-speech)
  // WS-CONNECTORS-NEXT-SESSION-HANDOFF §6A — Financial connectors (10)
  // EU + global banking + payments + MoR billing.
  'qonto',         // EU B2B banking — api_key (login + secret)
  'revolut',       // EU/US multi-currency biz — oauth
  'wise',          // Global multi-currency + FX — api_key (token + profile)
  'mercury',       // US business banking — api_key (token)
  'brex',          // US corporate cards + spend — oauth
  'ramp',          // US B2B spend mgmt — oauth
  'plaid',         // Bank-account aggregation — api_key (client_id+secret+access_token per Item)
  'gocardless',    // EU SEPA direct-debit — api_key (access token)
  'lemon_squeezy', // MoR SaaS billing — api_key
  'paddle',        // MoR SaaS billing — api_key (+ vendor_id)
  // Developer / no-code data platforms (operator add, 2026-05-24)
  'supabase',      // BaaS — Postgres + Auth + Storage + RPC, api_key (service_role)
  'airtable',      // No-code DB — Bases + Tables + Records, api_key (PAT)
  'cloudflare',    // Edge/network — DNS + Workers + KV + R2 + cache + zones, api_key (API token)
  // Automation bridge (handoff §6B)
  'zapier',        // Bidirectional automation hub — destinations + inbound webhooks
  // Accounting — real QuickBooks Online adapter (REST passthrough, OAuth2 +
  // realmId). See adapters/quickbooks + docs/specs/MOCK-PROVIDER-CLOUD.md.
  'quickbooks',    // Accounting — invoices / customers / P&L / payments
  // BROWSER-CONTROL — agent-driven browser provisioning/runtime for the no-API
  // long tail. The "credential" is a persistent, vaulted browser PROFILE (a user's
  // logged-in session) established via a one-time takeover login (authMode
  // 'browser_session'); the binding is personal-scope. Created programmatically by
  // runtime-api when a unit checks out a profile — NOT via the paste-credential flow.
  'browser_automation',
  // ── MASS-INTEGRATION marketplace (MISSING-CONNECTORS spec, descriptor-driven) ──
  // Real connectors built by marketplace/factory.ts from marketplace/descriptors.ts
  // (one row each). Seed batch; the 429-row inventory is appended here in tiers.
  // @MP-KINDS-START
  'apollo_io', 'klaviyo', 'shipstation', 'posthog', 'calendly', 'linkedin', 'shopify', 'docusign',
  'instagram', 'pipedrive', 'microsoft_365', 'google_business_profile', 'mailchimp', 'asana', 'xero', 'fireflies',
  'buffer', 'typeform', 'harvest', 'jobber', 'okta', 'pandadoc', 'toggl', 'clio',
  'mindbody', 'otter', 'square', 'bonsai', 'glofox', 'microsoft_entra', 'zoom', 'gorgias',
  'honeybook', 'mixpanel', 'freshbooks', 'housecall_pro', 'cal_com', 'easypost', 'airbnb', 'canva',
  'freshdesk', 'rippling', 'amplitude', 'datadog', 'inflow', 'make', 'pagerduty', 'productboard',
  'youtube', 'donorbox', 'etsy', 'bamboohr', 'bloomerang', 'dealersocket', 'faire', 'follow_up_boss',
  'tekmetric', 'tiktok', 'whatsapp_business', 'amazon_seller', 'booking_com', 'clickup', 'g2', 'google_meet',
  'reddit', 'trustpilot', 'clearbit', 'convertkit', 'google_analytics', 'google_search_console', 'meta_ads', 'shippo',
  'wordpress', 'amazon', 'attio', 'cdk', 'crunchbase', 'facebook', 'flexport', 'help_scout',
  'lightspeed', 'mls', 'sentry', 'todoist', 'trello', 'webflow', 'yelp', 'beehiiv',
  'bullhorn', 'clay', 'crisp', 'delighted', 'descript', 'fathom', 'hunter_io', 'simplepractice',
  'toast', 'aftership', 'bill_com', 'carta', 'dropbox', 'fleetio', 'github_actions', 'givebutter',
  'google_ads', 'gusto', 'indeed', 'monograph', 'mycase', 'netsuite', 'recruiterflow', 'shipbob',
  'shopmonkey', '1password', 'aisle_planner', 'ams360', 'ark_tms', 'autotrader', 'cars_com', 'customer_io',
  'deepl', 'docparser', 'fedex', 'figma', 'fresha', 'front', 'google_workspace_admin_sdk', 'jamf',
  'kvcore', 'launchdarkly', 'loom', 'microsoft_intune', 'n8n', 'postmark', 'truckstop_com', 'ups',
  'vagaro', 'vinsolutions', 'adobe_acrobat', 'agencybloc', 'alldata', 'app_store_connect', 'appbot', 'avalara',
  'booksy', 'carfax', 'chartmogul', 'coachaccountable', 'confluence', 'dependabot', 'dext', 'docsend',
  'dubsado', 'erank', 'expensify', 'google_alerts', 'google_trends', 'instantly', 'invoice_ninja', 'jane',
  'kajabi', 'karbon', 'knowbe4', 'later', 'lawpay', 'opentable', 'programa', 'redtail',
  'segment', 'statsig', 'statuspage', 'substack', 'tenantcloud', 'veryfi', 'visualping', 'wealthbox',
  'woocommerce', 'zillow', '7shifts', 'appcues', 'autocheck', 'autoleap', 'baselane', 'bqe_core',
  'capterra', 'cargurus', 'ccc_one', 'ebay', 'factor', 'fohlio', 'geotab', 'gingr',
  'gong', 'google_flights', 'grain', 'greenhouse', 'homebase', 'houzz_pro', 'hubdoc', 'ignition',
  'innago', 'intercom_articles', 'jotform', 'lawtoolbox', 'loop_returns', 'marketman', 'moego', 'mycarrier',
  'nhtsa_api', 'onfleet', 'openphone', 'paperbell', 'partstech', 'paypal', 'pixieset', 'planning_pod',
  'procore', 'product_hunt', 'refiner', 'resy', 'riverside', 'route4me', 'samsara', 'servicetitan',
  'showingtime', 'smartvault', 'squarespace', 'studio_ninja', 'survicate', 'teachable', 'terraform', 'twitter_x',
  'uptime_robot', 'vanta', 'visible_vc', 'volunteer_management_tool', 'vrbo', 'wild_apricot', 'wizer', 'zendesk_guide',
  'zonos', 'activecampaign', 'acv_auctions', 'adesa', 'aftershoot', 'ahrefs', 'aircall', 'airwallex',
  'amazon_business', 'angellist_talent', 'angi', 'apartments_com', 'appfolio', 'appfollow', 'applied_epic', 'ashby',
  'autosist', 'autura', 'availity', 'avalara_avatax', 'avvo', 'backblaze', 'beamer', 'betteruptime',
  'birdeye', 'black_book', 'black_diamond', 'bombora', 'buildium', 'builtwith', 'bullhorn_middle_office', 'bullhorn_timesheets',
  'buzzsprout', 'canny', 'caqh', 'carrd', 'circle', 'clerky', 'cloudbeds', 'clover',
  'contra', 'coupa', 'covermymeds', 'cq', 'curve', 'cvent', 'dall_e', 'damage_id',
  'dat_load_board', 'dealerrater', 'dealhub', 'dentrix', 'descartes_visual_compliance', 'detrack', 'discord', 'doordash',
  'dotloop', 'double_the_donation', 'drata', 'driveroo', 'dropbox_sign', 'duoplane', 'dutify', 'enterprise_arms',
  'eventbrite', 'exhibitly', 'expedia', 'ezlynx', 'facebook_dms', 'facebook_groups', 'facebook_marketplace', 'fillout',
  'fleetcor', 'flxpoint', 'fossa', 'frame_io', 'freshservice', 'fullstory', 'glossgenius', 'google_cloud',
  'google_lead_forms', 'google_merchant', 'google_play_console', 'helium_10', 'helpscout_docs', 'hemlane', 'hertz_business', 'heyreach',
  'hiscox', 'hootsuite', 'hotjar', 'instagram_shop', 'insureon', 'judge_me', 'keepa', 'kubernetes',
  'la_growth_machine', 'lateshipment_com', 'leadfeeder', 'lever', 'little_hotelier', 'manheim_market_report', 'marmalead', 'midjourney',
  'mitchell', 'mitchell_1', 'monday_com', 'motive', 'neverbounce', 'next_insurance', 'noticeable', 'onfido',
  'open_dental', 'opsgenie', 'opus_clip', 'panther', 'paperless_pipeline', 'paynearme', 'pic_time', 'podium',
  'pricelabs', 'proofpoint', 'proship', 'qima', 'rb2b', 'realtor_com_lead_inbox', 'recharge', 'record360',
  'referral_factory', 'refunzo', 'relay_bank', 'remindlo', 'rentredi_screening', 'returnlogic', 'reynolds_reynolds', 'rocketlane',
  'route', 'sanction_scanner', 'sellerqi', 'selly_automotive', 'semrush', 'sensitech', 'shiphazmat', 'shootproof',
  'skyslope', 'smartlead_ai', 'smoobu', 'snyk', 'sonarqube', 'sps_commerce', 'sumsub', 'tally',
  'tave', 'teamwork', 'the_knot', 'thumbtack', 'time_to_pet', 'tive', 'tolt', 'track1099',
  'tracker_rms', 'tradetab', 'trainerize', 'travefy', 'travel_booster', 'traxero', 'tremendous', 'tripadvisor',
  'trivy', 'turbotenant', 'typefully', 'uber_eats', 'unbounce', 'upwork', 'usps', 'verizon_connect',
  'wave', 'welcome_to_the_jungle', 'wellfound', 'wex_fleet', 'wheelhouse', 'whova', 'widewail', 'xtrachef',
  'zerobounce', 'zocks', 'zoominfo', 'lexware_office', 'sevdesk', 'visma_eaccounting', 'pennylane', 'datev',
  'exact_online', 'fortnox', 'holded', 'fakturownia', 'fatture_in_cloud', 'messagebird', 'dhl', 'inpost',
  'ringover', 'prestashop', 'acube_einvoicing', 'storecove', 'yousign', 'brevo', 'getresponse', 'helloasso',
  'signicat', 'allegro', 'bol_com', 'mirakl', 'gocardless_bank_data', 'tink', 'truelayer', 'mollie',
  'deel', 'payfit', 'personio', 'onoffice', 'ubiflow', 'idealista', 'immoscout24', 'sendcloud',
  'pleo', 'vies_vat', 'a3_wolterskluwer', 'cegid_loop', 'dinero', 'e_conomic', 'sellsy', 'poweroffice_go',
  'teamsystem', 'tripletex', 'tiime', 'moneybird', 'quipu', 'wfirma', 'shore', 'phorest',
  'swan', 'edenred', 'swile', 'bunq', 'finom', 'klarna', 'cm_com', 'sinch',
  'vonage', 'telnyx', 'axonaut', 'nocrm', 'teamleader', 'colissimo', 'mondial_relay', 'postnl',
  'postnord', 'dpd', 'gls', 'agicap', 'handelsregister_de', 'pappers', 'companies_house_uk', 'shopware',
  'mitid', 'bankid_se', 'franceconnect', 'aruba_einvoicing', 'peppol_access_point', 'aruba_einvoice_it', 'chorus_pro_fr', 'ksef_pl',
  'avalara_einvoicing', 'chorus_pro', 'docaposte_seres_pa', 'qvalia', 'pagero', 'skribble', 'universign', 'scrive',
  'mailjet', 'organilog', 'synchroteam', 'iraiser', 'didomi', 'veriff', 'idnow', 'cdiscount_octopia',
  'fnac_darty', 'kaufland_marketplace', 'manomano', 'otto_market', 'zalando_partner', 'lengow', 'powens', 'bridge_api',
  'klarna_kosma', 'yapily', 'sumup', 'viva_com', 'adyen', 'factorial', 'hibob', 'lucca',
  'remote', 'sage_payroll', 'sd_worx', 'silae', 'apimo', 'reapit', 'estatesync', 'funda',
  'immobiliare_it', 'leboncoin', 'seloger', 'link_mobility', 'shipmondo', 'webshipper', 'boxtal', 'payhawk',
  'spendesk', 'quaderno', 'taxdoo', 'sovos', 'fonoa', 'aeat_sii_es', 'chift', 'dougs',
  'buchhaltungsbutler', 'yuki', 'contasimple', 'fattura24', 'shine', 'n26_business', 'tide', 'boursorama_pro',
  'anytime', 'poste_italiane', 'societe_com', 'benevity', 'ecosio', 'galaxy_gateway', 'signwell', 'praxedo',
  'joblogic', 'sortly', 'candis', 'billy', 'e_boekhouden', 'ebp', 'fastbill', 'sage_accounting',
  'snelstart', 'twinfield', 'sage_es', 'infakt', 'simplybook_me', 'doctolib', 'timify', 'idin',
  'treezor', 'pluxee', 'memo_bank', 'holvi', 'riverty', 'salesflare', 'brt', 'bring',
  'correos', 'evri', 'kavkom', 'ovh_telephony', 'zadarma', 'kvk_nl', 'diabolocom', 'lightspeed_ecom',
  'itsme', 'spid_cie', 'basware', 'tradeshift', 'openapi_sdi', 'edicom', 'comarch_einvoicing', 'namirial_esaw',
  'oodrive_sign', 'comarch_erp', 'sarbacane', 'bigchange', 'twimm', 'kizeo_forms', 'axeptio', 'usercentrics',
  'vosfactures', 'fourthline', 'ubble', 'back_market', 'emag_marketplace', 'mangopay', 'idealo', 'channable',
  'satispay', 'assoconnect', 'enable_banking', 'salt_edge', 'payplug', 'nexi_xpay', 'multisafepay', 'saferpay',
  'tpay', 'fintecture', 'ideal', 'cegid', 'lano', 'papaya_global', 'workday', 'hektor',
  'brainbay', 'fotocasa', 'otodom', 'rightmove', 'nshift', 'shippingbo', 'mooncard', 'soldo',
  'dragn_survey', 'lovat', 'marosa', 'maesn', 'henrri', 'rakuten_fr', 'veepee', 'lemonway',
  'beezup', 'channeladvisor', 'linxo_connect', 'neonomics', 'tarabut', 'stancer', 'buckaroo', 'blik',
  'nibelis', 'flowfact', 'zoopla', 'threecx', 'packlink_pro', 'octobat', 'bpost', 'chronopost',
  // @MP-KINDS-END
] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

export const ConnectorKindSchema = z.enum(CONNECTOR_KINDS);

// ── Auth methods ─────────────────────────────────────────────────────────────
// `oauth`             — preferred path for SaaS integrations (Stripe/Slack/GitHub).
// `api_key`           — paste a static key (LLM api keys; Stripe-style API keys).
// `inbound_webhook`   — read-only signature verification, no outbound creds.
// `wif`               — Workload Identity Federation (RFC 7523 jwt-bearer).
//                       Anthropic enterprise federation; short-lived tokens.
// `wif_admin_minted`  — One-shot admin key → per-workspace service-account-key
//                       mint via OpenAI Admin API. Admin key never persists.
// `vertex_wif`        — Google Vertex AI WIF via Google STS + service-account
//                       impersonation; per-call `labels` tag for cost split-out.
//
// Per-connector `authModes` (plural) declares which modes the connector
// supports. Symmetric three-provider model (D52 reshaped + D65 added
// 2026-05-24 — subscription mode dropped from OpenAI):
//   Anthropic         = ['api_key', 'wif']
//   OpenAI            = ['api_key', 'wif_admin_minted']
//   Google            = ['api_key', 'vertex_wif']
//   Stripe/Slack/GitHub = ['oauth']
// The connector module LITERALLY HAS NO HANDLER for unsupported modes —
// banned modes are structurally impossible, not just UI-hidden.
export const AUTH_METHODS = [
  'oauth',
  'api_key',
  'inbound_webhook',
  'wif',
  'wif_admin_minted',
  'vertex_wif',
  // Google Workspace domain-wide delegation — a service account a customer's
  // super-admin authorizes once impersonates users across the whole org (no
  // per-user OAuth). See WS-CONNECTORS-google-workspace-domain-wide.md.
  'google_dwd',
  // BROWSER-CONTROL — a persistent browser PROFILE (cookies/localStorage) the
  // user established via a one-time takeover login. Not a paste-able secret: a
  // browser_automation binding is created programmatically (runtime-api), so this
  // mode has no createConnection paste validator (the paste endpoint 501s it).
  'browser_session',
] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];
export const AuthMethodSchema = z.enum(AUTH_METHODS);

// ── Binding status ───────────────────────────────────────────────────────────
// `pending`  — OAuth flow started, waiting on callback (state token issued).
// `active`   — credential vaulted, ready for use.
// `revoked`  — operator disconnected or remote side invalidated the token.
// `broken`   — last action / refresh failed; surface via WS8 + the UI.
export const BINDING_STATUSES = ['pending', 'active', 'revoked', 'broken'] as const;
export type BindingStatus = (typeof BINDING_STATUSES)[number];
export const BindingStatusSchema = z.enum(BINDING_STATUSES);

// ── Connector definition (registry shape) ────────────────────────────────────
export interface ConnectorOAuthConfig {
  /** Full authorize URL incl. provider host. e.g. https://github.com/login/oauth/authorize */
  authorizeUrl: string;
  /** Token-exchange URL (POST). */
  tokenUrl: string;
  /** Scopes requested at authorize. Space-joined into the URL — keep this minimal
   *  per WS4's least-privilege principle. */
  scopes: readonly string[];
  /** Names of env vars holding the client id / secret. Reads them at flow time
   *  so a missing-secret is a runtime config error (loud), not a boot-time crash. */
  clientIdEnv: string;
  clientSecretEnv: string;
  /** Request a long-lived refresh token at authorize time. Providers that mint
   *  short-lived access tokens (Google: ~1h) only return a refresh token when
   *  the authorize URL carries `access_type=offline` + `prompt=consent`. Set
   *  this for connectors whose fleet must keep acting after the access token
   *  expires — `actionDispatcher.ensureFreshOAuthCredential` then renews it. */
  offline?: boolean;
  /** CONTEXT-GENESIS §7.1 staged scope — a named ladder of narrower→wider scope sets
   *  (e.g. `metadata` then `readonly` for the Gmail onboarding sweep). When the OAuth start
   *  is called with a `scopeStage`, exactly that stage's scopes are requested (and recorded
   *  on the binding) instead of the full `scopes` set — progressive consent, escalated only
   *  when its value is already visible. Absent → the legacy full-grant flow (unchanged). */
  scopeStages?: Readonly<Record<string, readonly string[]>>;
}

// ── Actions + Widgets (WS-CONNECTORS-MARKETPLACE P7) ──────────────────────────
// An `Action` is a server-side handler the agent invokes via the MCP tool
// `<kind>.<action.name>` (hot-loaded per active connection — see
// agent-runtime/mcp-agent-server/connectors-registry.js). The handler runs
// IN-SERVICE on workspaces-api (NOT in the agent sandbox) so the provider
// credential never crosses the agent boundary. Per D64 widget click events
// also dispatch through this same shape — no agent in the click loop.
//
// Return envelope `{ data, widget? }` — `data` is the structured result the
// agent sees in its tool-result stream; `widget` is an optional Block Kit doc
// (`@nomik/widgets/types::BlockKitDoc`) the chat surface attaches to the
// turn. v1 keeps the BlockKitDoc shape duck-typed here (unknown) — the
// frontend validates via the @nomik/widgets/types Zod schema at the dialect
// boundary; pulling that schema into workspaces-api would create a circular
// dep (widgets pkg should stay frontend-facing).
export interface ConnectorActionContext {
  /** workspace.connector_binding row id this invocation runs against. */
  readonly bindingId: string;
  /** Workspace UUID (RLS-scoped). */
  readonly workspaceId: string;
  /** Principal id that invoked the action (`identity.principals.id` — NOT JWT user id). */
  readonly principalId: string;
  /** The binding's auth mode. Lets a handler pick the right client shape when a
   *  connector supports several modes for one kind (e.g. google_workspace =
   *  per-user `oauth` vs company-wide `google_dwd`). Optional for back-compat:
   *  absent means "infer from the credential shape" (single-mode connectors). */
  readonly authMode?: AuthMethod;
  /** Decrypted credential as the connector expects it. For OAuth-mode
   *  bindings, the access token string; for api_key bindings, the raw
   *  payload object. Connector's responsibility to know which shape. */
  readonly credential: unknown;
  /** Optional Postgres pool — passed by the dispatch route. Action handlers
   *  that need workspace-scoped read access (e.g. anthropic.cost_card aggregates
   *  workspace.cost_event) consume this; others ignore. Typed loose to avoid
   *  workspaces-api ↔ @nomik/platform import cycles in adapter modules. */
  readonly db?: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
  /** Abort signal carrying the dispatcher's action timeout. Adapters that make
   *  outbound HTTP calls forward it to `fetch({ signal })` so a hung external
   *  provider is truly aborted (not just abandoned). See CONNECTION-POOLING.md §8. */
  readonly signal?: AbortSignal;
}

export interface ConnectorActionResult<TData = unknown> {
  /** Structured result the agent sees in its tool-result stream. */
  readonly data: TData;
  /** Optional Block Kit doc (BlockKitDoc per @nomik/widgets v1) — when
   *  present, the chat surface renders it as an attachment to the agent
   *  turn. v1 typed as `unknown` here to avoid a workspaces-api ↔ widgets
   *  cyclic dep; the renderer's safeParse catches malformed payloads. */
  readonly widget?: unknown;
}

export interface ConnectorActionDefinition<TInput = unknown, TData = unknown> {
  /** Action name; tool name is `<connector.kind>.<action.name>`. Most connectors
   *  expose a single generic passthrough action (`github.api`, `slack.api`,
   *  `brex.request`) covering the whole provider API — see sdkPassthrough.ts /
   *  restPassthrough.ts. */
  readonly name: string;
  /** Description fed to the agent's tool catalog. Should encode WHEN to
   *  reach for the tool, not just its mechanics. */
  readonly description: string;
  /** Zod schema for the input payload. The dispatch route validates incoming
   *  bodies against this before invoking the handler — invalid input → 400. */
  readonly inputSchema: ZodSchema<TInput>;
  /** The handler. Runs in workspaces-api process; sees the decrypted
   *  credential. Throws on provider errors — the dispatch route catches and
   *  returns 502 'external-error' with the provider message redacted of
   *  credential leak risk. */
  readonly handler: (input: TInput, ctx: ConnectorActionContext) => Promise<ConnectorActionResult<TData>>;
  /** Action Gate (ACTION-APPROVAL-GATE.md) per-action risk override. Omitted ⇒
   *  the connector KIND's default in risk.ts applies (most passthrough actions).
   *  Set this only when one action on a connector needs a different category
   *  than its kind's default. */
  readonly riskCategory?: RiskCategory;
  /** Per-CALL risk classifier — wins over static riskCategory + kind-default
   *  when present. The whole point: SDK-passthrough actions (`gmail_api`,
   *  `slack.api`, `github.api`) cover BOTH reads and writes under one tool
   *  name. The connector-kind default treats every call as the writes-class
   *  risk (`outbound`, `release`, …) and over-gates reads. This hook lets the
   *  adapter inspect the actual method/input and return `null` for reads
   *  (free — bypass the gate entirely) and the appropriate category for
   *  writes. Returning `null` means "non-consequential — no approval needed". */
  readonly classifyRisk?: (input: TInput) => RiskCategory | null;
  /** Per-CALL verb classifier — names the coarse intent ("read", "send",
   *  "write", "admin"). The standing-grant table is keyed on
   *  (workspace, agent, connectorKind, actionName, verb), so this string is
   *  the grant scope: approve `gmail_api:send` once → all future sends free. */
  readonly classifyVerb?: (input: TInput) => string | null;
  /** Per-call MONEY classifier — for a money-category action, extract the spend
   *  (amount + optional payee + currency) the call would move, so a SIGNED
   *  mandate can be metered against it at the dispatch chokepoint. Return null
   *  when the call moves no money (a read, or a non-transfer write) → it holds /
   *  grants as usual. Extraction is server-side (never agent-declared) so the
   *  agent can't understate an amount to slip under the cap, and conservative
   *  (return null on any ambiguity → the call holds for approval). */
  readonly classifyAmount?: (input: TInput) => { amount: number; payee?: string; currency?: string } | null;
  /** Per-call validation hook that runs AFTER zod parsing but BEFORE the gate
   *  decision (and again before handler dispatch). Returns null to accept, a
   *  non-null error string to REJECT. Use for cross-field/per-method
   *  requirements zod's static schema can't express (e.g. "userId is
   *  required when method starts with users.*"). Catching at the dispatcher
   *  level prevents a malformed call from being queued for futile operator
   *  approval — the agent gets an actionable error upfront. */
  readonly refineInput?: (input: TInput) => string | null;
}

export interface Connector {
  readonly kind: ConnectorKind;
  readonly displayName: string;
  /** Modes this connector supports. WS4 Phase 1 OAuth connectors declare
   *  `['oauth']`; LLM connectors declare 1–3 modes per kind (per D52). The
   *  module MUST refuse to handle a mode not in this array — banned modes
   *  (e.g. 'subscription' for Anthropic) are structurally impossible because
   *  no handler exists, not because the UI hides them. */
  readonly authModes: readonly AuthMethod[];
  /** Present when 'oauth' is in authModes. */
  readonly oauth?: ConnectorOAuthConfig;
  /** Webhook event classes this connector emits (e.g. 'threshold' for Stripe
   *  payment_failed). Used by the trigger engine's eventClass match. */
  readonly emits: readonly (typeof EVENT_CLASSES)[number][];
  /** P7 — Agent-callable actions exposed by this connector while a binding
   *  is `active`. Hot-loaded as MCP tools by agent-runtime/mcp-agent-server/
   *  connectors-registry.js. Optional: an empty/absent actions array means
   *  the connector has no agent-callable surface (LLM kinds in v1 — the LLM
   *  IS the engine, not a tool). */
  readonly actions?: ReadonlyArray<ConnectorActionDefinition>;
  /** CONNECTOR-PLANE-V2 §4 (2026-05-31) — operator-curated allowlist of actions that
   *  warrant their OWN top-level MCP tool (rather than living only behind the
   *  `<kind>_action` umbrella). Trade-off: each eager action adds ~120 tok to every
   *  agent turn's tool-list — only justify it for actions invoked on the majority of
   *  active-binding sessions (e.g. `gmail_api` when google_workspace is bound). All
   *  actions remain dispatchable via the umbrella regardless. CI gate caps at 2.
   *  Default `[]` (umbrella-only). */
  readonly eagerActions?: readonly string[];
}

// ── Binding (DB row + insert shape) ──────────────────────────────────────────
// The PG row exactly mirrors workspace.connector_binding (migration 080 +
// migration 101 LLM extensions). The `credentials_vault_ref` is the
// @nomik/platform/vault key_name — NOT the plaintext. Per WS4 §2.3 + the
// credentials design doc, the cleartext must never appear in Postgres.
//
// Migration 101 added authMode/tierDetected/lastValidatedAt/lastUsedAt:
//   • authMode         — which mode this binding uses (api_key, subscription,
//                        wif, etc.). One workspace can hold multiple bindings
//                        of the same kind in different modes (the unique
//                        partial index is (workspace, kind, authMode) WHERE
//                        status='active' per migration 101).
//   • tierDetected     — what the validator detected ("Tier 4 org", "Pro",
//                        "AI Studio"). Surfaced in the integrations UI.
//   • lastValidatedAt  — when the credential was last test-called successfully.
//   • lastUsedAt       — when the runtime last drew on this credential.
export interface ConnectorBindingRow {
  id: string;
  workspaceId: string;
  kind: ConnectorKind;
  authMode: AuthMethod;
  status: BindingStatus;
  credentialsVaultRef: string | null;
  tierDetected: string | null;
  lastValidatedAt: Date | null;
  lastUsedAt: Date | null;
  createdByPrincipalId: string;
  createdAt: Date;
  // CONNECTOR-PRINCIPAL-BINDING (migration 166). NULL = workspace-scope (shared).
  boundPrincipalId: string | null;
  /** Self-describing installer snapshot — see migration 166 / §5.3. */
  installedFor: Record<string, unknown> | null;
  /** Account discriminator when a principal holds >1 binding of the same kind. */
  label: string | null;
  isDefaultForPrincipal: boolean;
}

// Insert input — what the controller hands the repo on create. The vault ref is
// resolved server-side from the OAuth callback exchange or API-key submit; the
// caller never specifies it. The pending row carries no ref until the callback
// fires (status='pending' → 'active' transition writes it).
//
// authMode is required. tierDetected is optional and is set by the paste path
// (LLM api_key flow) which validates inline before inserting. When status is
// 'active' the repo also auto-stamps last_validated_at; for 'pending' it stays
// null until activate() runs.
//
// lastUsedAt is never set on insert — it's updated by markUsed() when the
// runtime draws on the binding's credential.
export interface ConnectorBindingInsert {
  workspaceId: string;
  kind: ConnectorKind;
  authMode: AuthMethod;
  status: BindingStatus;
  credentialsVaultRef: string | null;
  createdByPrincipalId: string;
  tierDetected?: string;
  // CONNECTOR-PRINCIPAL-BINDING — omit / null = workspace-scope (the default for
  // every workspace_only kind and for the api_key/paste paths). Set to the
  // installing principal's id for a principal-scope install (§6.2/§6.3).
  boundPrincipalId?: string | null;
  installedFor?: Record<string, unknown> | null;
}

// ── Connector event (inbound webhook) ────────────────────────────────────────
// What a connector emits AFTER verifying a webhook signature. Shape mirrors the
// @nomik/platform/events envelope minus `actor` (the connector is a system
// actor — the engine fills it). Each connector also adds a typed payload.
export const ConnectorEventSchema = z
  .object({
    /** Connector-namespaced event type, e.g. 'stripe.payment_failed'. */
    type: z.string().min(1),
    /** Routing class — must be one of the @nomik/platform/events 4. */
    eventClass: z.enum(EVENT_CLASSES),
    workspaceId: z.string().uuid(),
    bindingId: z.string().uuid(),
    /** Free-shape payload — the connector's typed body. Validated per-connector,
     *  not at this envelope. */
    payload: z.record(z.string(), z.unknown()),
    /** ISO-8601 timestamp the connector observed the event. */
    observedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type ConnectorEvent = z.infer<typeof ConnectorEventSchema>;

// ── Automation rule (DB row + insert) ────────────────────────────────────────
export const AutomationConditionSchema = z
  .object({
    /** When set, only fires for events whose `type` matches this literal. */
    matchType: z.string().min(1).optional(),
    /** When set, only fires when payload[<key>] equals one of `values`. */
    payloadEquals: z
      .object({ key: z.string().min(1), values: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1) })
      .optional(),
    /** When set, only fires when payload[<key>] >= `threshold` (numeric). */
    payloadGte: z.object({ key: z.string().min(1), threshold: z.number() }).optional(),
  })
  .strict();

export type AutomationCondition = z.infer<typeof AutomationConditionSchema>;

// Action declaration — what the engine emits when a rule matches.
//
// Five variants:
//   'emit.event'       — Phase 1 default: publish `t.<ws>.automations.<rule>.fired`
//                        with an opaque `body`. No further action is taken; downstream
//                        subscribers (notifications, dashboards) consume the firing.
//   'connector.action' — Tier 1.1 (Phase 2): the firing publish carries a
//                        connector dispatch payload. ConnectorActionBroker
//                        resolves the binding (explicit `bindingId` or
//                        firstActive(`kind`)), validates `input` against the
//                        action's zod schema, and invokes the handler
//                        in-process via the same actionDispatcher helper the
//                        HTTP route uses.
//   'widget.render'    — Phase E (D-PE-9): broker publishes the rule body's
//                        `blocks` as a system-author widget message on
//                        `t.<wsId>.channels.<channelId>.messages`. The
//                        workspace-web channel feed renders it inline.
//   'mention.agent'    — Phase E: broker writes a task to the workspace's
//                        `AGENT_TASKS` KV via the per-workspace bus, owner =
//                        `agent_id`, body = `text`. The agent's worker KV
//                        watcher wakes the agent on insert.
//   'send.notification'— Phase E: broker calls the WS8 notifications module
//                        with `{ channels, template_key, payload }`. WS8 owns
//                        the dial / quiet-hours / per-channel transport.
//
// Per the WS-CONNECTORS-PHASE-E-COMPLETION D-PE-7 decision (operator-locked
// 2026-05-25), routing targets live IN the discriminator body — no migration
// for separate columns, no JSONB-vs-column reconstruction.
//
// Discriminated union on `type` so the broker can switch cleanly without
// nullable fields leaking across variants.
export const AutomationActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('emit.event'),
    body: z.record(z.string(), z.unknown()).default({}),
  }).strict(),
  z.object({
    type: z.literal('connector.action'),
    kind: ConnectorKindSchema,
    /** Optional — when omitted, broker resolves the first active binding of
     *  the kind in the workspace (`firstActive(kind)`). Set this when the
     *  workspace has multiple bindings of the same kind (two Slacks, two
     *  GitHubs) and the rule must target a specific one. */
    bindingId: z.string().uuid().optional(),
    /** Must match an action exported by the connector's `actions[]`. The
     *  broker rejects with outcome `unknown-action` if not found. */
    actionName: z.string().min(1),
    /** Input passed to the connector's action handler. Shape is per-action
     *  (zod-validated against `action.inputSchema` at dispatch time). */
    input: z.unknown().default({}),
  }).strict(),
  z.object({
    type: z.literal('widget.render'),
    /** Channel that receives the rendered widget. The broker publishes it as a
     *  ChannelMessage on the gateway's `t.<ws>.agents.channel.<channel_id>`
     *  subject/stream (AGENT_CHANNELS). Free-shape string because channels in
     *  WS-ISO are workspace-account-namespaced — no cross-workspace FK to
     *  enforce. The channel feed tolerates unknown channels by ignoring it. */
    channel_id: z.string().min(1),
    /** @nomik/widgets Block Kit doc. Validated structurally only at the
     *  schema layer; the channel renderer does dialect-level zod parsing
     *  at the trust boundary. */
    blocks: z.array(z.unknown()).min(1),
  }).strict(),
  z.object({
    type: z.literal('mention.agent'),
    /** Target agent — must exist in workspace.agents at fire time. Broker
     *  writes outcome='invalid-action-input' when the agent is absent.
     *  Soft-archive on agent delete (D49) keeps mentions referring to
     *  the agent traceable even after the agent is gone. */
    agent_id: z.string().uuid(),
    /** Mention body the agent sees in its inbox. Capped at 2000 chars —
     *  the operator should write a CONCISE prompt; the agent's full
     *  payload context comes from the firing envelope. */
    text: z.string().min(1).max(2000),
  }).strict(),
  z.object({
    type: z.literal('send.notification'),
    /** Channels to fan out — WS8's per-channel transport (email / in-app /
     *  slack DM) owns the actual delivery. Operator picks the set on rule
     *  creation; quiet-hours / dial-tuning happens at WS8 dispatch time. */
    channels: z.array(z.enum(['email', 'in_app', 'slack'])).min(1),
    /** Template key in WS8's template catalog. Broker passes the firing
     *  payload as the template's interpolation context. */
    template_key: z.string().min(1),
  }).strict(),
]);

export type AutomationAction = z.infer<typeof AutomationActionSchema>;

// The gate class on an automation maps onto WS11's consequential set when the
// action is consequential (money / outbound / destructive / access / org /
// release). Phase 1 records the marker; WS11 enforces it at action-emit time.
// `null` = ungated (routine internal action).
export const GATE_CLASSES = ['money', 'outbound', 'destructive', 'access', 'org', 'release'] as const;
export type GateClass = (typeof GATE_CLASSES)[number];

export const AutomationRuleInsertSchema = z
  .object({
    workspaceId: z.string().uuid(),
    name: z.string().min(1).max(120),
    triggerEventClass: z.enum(EVENT_CLASSES),
    condition: AutomationConditionSchema,
    action: AutomationActionSchema,
    gateClass: z.enum(GATE_CLASSES).nullable(),
    enabled: z.boolean().default(true),
    createdByPrincipalId: z.string().uuid(),
  })
  .strict();

export type AutomationRuleInsert = z.infer<typeof AutomationRuleInsertSchema>;

export interface AutomationRuleRow {
  id: string;
  workspaceId: string;
  name: string;
  triggerEventClass: (typeof EVENT_CLASSES)[number];
  condition: AutomationCondition;
  action: AutomationAction;
  gateClass: GateClass | null;
  enabled: boolean;
  createdByPrincipalId: string;
  createdAt: Date;
}
