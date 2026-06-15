// Marketplace Tier EU-1 (b) — descriptor rows. The LAST 22 connectors of A.1 in
// docs/specs/EU-360-RECIPE-AND-CONNECTOR-GAP-2026-06-04.md (real official EU APIs,
// REST/GraphQL passthrough). Spread into MARKETPLACE_DESCRIPTORS by descriptors.ts.
// `// 🔶 gated` = real public API but production/credentials require a partner/cert
// application. `// NOTE:` = an auth caveat (HMAC / OAuth1.0a signing) the generic
// HTTP client may not fully satisfy. `// ✅` = self-serve. Country list appended.
import type { ConnectorDescriptor } from './factory';

export const EU1B_DESCRIPTORS: readonly ConnectorDescriptor[] = [
  // Email marketing
  { kind: 'getresponse', displayName: 'GetResponse', category: 'Email marketing', auth: 'api_key', baseURL: 'https://api.getresponse.com/v3', authScheme: 'header', authParam: 'X-Auth-Token', authPrefix: 'api-key ', risk: 'outbound', scope: 'workspace_only', demand: 8 }, // ✅ PL DE FR ES IT NL SE NO — keys expire after 90d unused

  // Fundraising / nonprofit
  { kind: 'helloasso', displayName: 'HelloAsso', category: 'Fundraising', auth: 'oauth', baseURL: 'https://api.helloasso.com/v5', oauth: { authorizeUrl: 'https://auth.helloasso.com/authorize', tokenUrl: 'https://api.helloasso.com/oauth2/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only', demand: 8 }, // ✅ FR — client-credentials grant; access token 30min, refresh 1mo

  // Identity / eID aggregator
  { kind: 'signicat', displayName: 'Signicat eID & Wallet Hub', category: 'Identity verification', auth: 'oauth', baseURL: 'https://{domain}.signicat.com', oauth: { authorizeUrl: 'https://{domain}.signicat.com/auth/open/connect/authorize', tokenUrl: 'https://{domain}.signicat.com/auth/open/connect/token', scopes: ['openid'], offline: true }, risk: 'access', scope: 'workspace_only', demand: 7 }, // 🔶 gated — per-tenant {domain} // FR DE ES IT NL BE SE NO


  // Marketplace
  { kind: 'allegro', displayName: 'Allegro', category: 'Marketplace', auth: 'oauth', baseURL: 'https://api.allegro.pl', oauth: { authorizeUrl: 'https://allegro.pl/auth/oauth/authorize', tokenUrl: 'https://allegro.pl/auth/oauth/token', scopes: [], offline: true }, risk: 'data', scope: 'workspace_only', demand: 7 }, // ✅ PL CZ SK — access 12h / refresh 3mo
  { kind: 'bol_com', displayName: 'bol.com', category: 'Marketplace', auth: 'oauth', baseURL: 'https://api.bol.com', oauth: { authorizeUrl: 'https://login.bol.com/token', tokenUrl: 'https://login.bol.com/token', scopes: [] }, risk: 'data', scope: 'workspace_only', demand: 6 }, // 🔶 gated — client_credentials; needs KvK/BCE + IBAN + NL VAT // NL BE

  // Marketplace integration layer
  { kind: 'mirakl', displayName: 'Mirakl', category: 'Marketplace', auth: 'api_key', baseURL: '{baseURL}', authScheme: 'header', authParam: 'Authorization', risk: 'data', scope: 'workspace_only', demand: 7 }, // 🔶 gated — per-operator instance baseURL; key in Authorization header // FR DE ES IT NL BE PL SE // per-tenant

  // Open banking / bank data (AISP)
  { kind: 'gocardless_bank_data', displayName: 'GoCardless Bank Account Data', category: 'Open banking', auth: 'oauth', baseURL: 'https://bankaccountdata.gocardless.com/api/v2', oauth: { authorizeUrl: 'https://bankaccountdata.gocardless.com/api/v2/token/new/', tokenUrl: 'https://bankaccountdata.gocardless.com/api/v2/token/new/', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only', demand: 9 }, // ✅ GB FR DE ES IT NL BE PL — SECRET_ID+SECRET_KEY → Bearer; free tier
  { kind: 'tink', displayName: 'Tink (Visa) — Account Information', category: 'Open banking', auth: 'oauth', baseURL: 'https://api.tink.com', oauth: { authorizeUrl: 'https://link.tink.com/1.0/transactions/connect-accounts', tokenUrl: 'https://api.tink.com/api/v1/oauth/token', scopes: ['accounts:read', 'transactions:read'], offline: true }, risk: 'money', scope: 'workspace_only', demand: 8 }, // 🔶 gated — production Enterprise-gated, sandbox self-serve // FR DE ES IT NL BE PL SE
  { kind: 'truelayer', displayName: 'TrueLayer — Data API', category: 'Open banking', auth: 'oauth', baseURL: 'https://api.truelayer.com/data/v1', oauth: { authorizeUrl: 'https://auth.truelayer.com/', tokenUrl: 'https://auth.truelayer.com/connect/token', scopes: ['info', 'accounts', 'balance', 'transactions'], offline: true }, risk: 'money', scope: 'workspace_only', demand: 8 }, // 🔶 gated — sandbox self-serve, live requires approval // GB IE FR DE ES IT NL PL

  // Payments (EU PSP)
  { kind: 'mollie', displayName: 'Mollie', category: 'Payments', auth: 'api_key', baseURL: 'https://api.mollie.com/v2', authScheme: 'bearer', risk: 'money', scope: 'workspace_only', demand: 9 }, // ✅ NL BE DE FR AT ES IT GB — self-serve test/live keys

  // Payroll & HR
  { kind: 'deel', displayName: 'Deel', category: 'Payroll / HR', auth: 'oauth', baseURL: 'https://api.letsdeel.com/rest/v2', oauth: { authorizeUrl: 'https://app.deel.com/oauth2/authorize', tokenUrl: 'https://app.deel.com/oauth2/tokens', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only', demand: 7 }, // ✅ FR DE ES IT NL PL SE NO — org token never expires; OAuth token 30d
  { kind: 'payfit', displayName: 'PayFit', category: 'Payroll / HR', auth: 'oauth', baseURL: 'https://partner-api.payfit.com', oauth: { authorizeUrl: 'https://oauth.payfit.com/authorize', tokenUrl: 'https://oauth.payfit.com/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only', demand: 7 }, // ✅ FR ES UK DE IT — OAuth2 Bearer or private API key
  { kind: 'personio', displayName: 'Personio', category: 'HR / HRIS', auth: 'oauth', baseURL: 'https://api.personio.de/v2', oauth: { authorizeUrl: 'https://api.personio.de/v2/auth/token', tokenUrl: 'https://api.personio.de/v2/auth/token', scopes: [], offline: true }, risk: 'org', scope: 'workspace_only', demand: 7 }, // ✅ DE ES NL FR IT PL SE FI — client_credentials → 'papi-' bearer (24h)

  // Real estate agency CRM
  { kind: 'onoffice', displayName: 'onOffice', category: 'Real estate', auth: 'api_key', baseURL: 'https://api.onoffice.de/api/stable/api.php', authScheme: 'bearer', risk: 'data', scope: 'workspace_only', demand: 6 }, // 🔶 gated — NOTE: needs OAuth token + HMAC-SHA256 request signing (not satisfied by generic client) // DE AT ES IT CH SI HR GB

  // Real estate listing distribution (multi-portal gateway)
  { kind: 'ubiflow', displayName: 'Ubiflow', category: 'Real estate', auth: 'api_key', baseURL: 'https://api.ubiflow.net', authScheme: 'bearer', risk: 'release', scope: 'workspace_only', demand: 6 }, // 🔶 gated — per-account API key, commercial Ubiflow account required // FR BE ES PT IT

  // Real estate portal
  { kind: 'idealista', displayName: 'Idealista', category: 'Real estate', auth: 'oauth', baseURL: 'https://api.idealista.com/3.5', oauth: { authorizeUrl: 'https://api.idealista.com/oauth/token', tokenUrl: 'https://api.idealista.com/oauth/token', scopes: [] }, risk: 'data', scope: 'workspace_only', demand: 6 }, // 🔶 gated — client_credentials (Basic base64), approval-gated // ES PT IT
  { kind: 'immoscout24', displayName: 'ImmoScout24', category: 'Real estate', auth: 'api_key', baseURL: 'https://api.immobilienscout24.de', authScheme: 'header', authParam: 'Authorization', risk: 'release', scope: 'workspace_only', demand: 6 }, // 🔶 gated — NOTE: OAuth 1.0a per-request signing (not satisfied by generic client) // DE AT

  // Shipping (multi-carrier, EU)
  { kind: 'sendcloud', displayName: 'Sendcloud', category: 'Shipping', auth: 'basic', baseURL: 'https://panel.sendcloud.sc/api/v2', risk: 'data', scope: 'workspace_only', demand: 8 }, // ✅ NL FR DE ES IT BE PL SE — Basic: username=Public Key, password=Secret Key

  // Spend management / corporate cards
  { kind: 'pleo', displayName: 'Pleo', category: 'Spend management', auth: 'api_key', baseURL: 'https://external.pleo.io/v1', authScheme: 'bearer', risk: 'money', scope: 'workspace_only', demand: 7 }, // ✅ DK DE ES FR NL BE SE IE — self-serve scoped API keys

  // Tax compliance / VAT validation
  { kind: 'vies_vat', displayName: 'VIES (EU VAT validation)', category: 'Tax compliance', auth: 'api_key', baseURL: 'https://ec.europa.eu/taxation_customs/vies/rest-api', authScheme: 'bearer', risk: 'data', scope: 'workspace_only', demand: 9 }, // ✅ EU-27 + XI — NOTE: public service, no auth required (empty bearer ignored)
];

// SKIPPED (not emitted): `ksef` (❓ unknown — KSeF 2.0 government clearance API has
// no simple authorize/token flow: a KSeF token → stateful session → FA(3) XML submit
// → poll/UPO confirmation; not representable by the generic descriptor client).
