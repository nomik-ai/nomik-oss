// Marketplace Tier EU-2 (HIGH) — slice A: the first 23 connector rows of the
// EU-360 gap doc §A.2, in document order. Real official EU SaaS APIs (REST/GraphQL
// passthrough). Spread into MARKETPLACE_DESCRIPTORS by descriptors.ts.
//
// `// ✅` = self-serve API access; `// 🔶` = gated (partner program / approval /
// plan-locked key issuance — registered best-effort, the generic client still
// works once the user holds a credential). `// NOTE:` = an auth/host caveat the
// generic descriptor client may not fully satisfy (custom multi-token handshakes,
// per-tenant subscription headers) — registered to the closest scheme + bearer.
//
// SDK-FIRST audit: none of these EU providers ship a clean, official, actively-
// maintained resource-tree Node/TS SDK on npm (bunq = community-only/6yr-stale;
// Swan = GraphQL, no resource-tree client; quipu = PHP only; poweroffice = .NET).
// So REST passthrough is correct for every row — no `sdkPackage` set.
//
// Endpoints sourced from the doc Build/Auth notes; OAuth authorize/token URLs that
// the doc truncated were resolved from provider developer docs.
import type { ConnectorDescriptor } from './factory';

export const EU2A_DESCRIPTORS: readonly ConnectorDescriptor[] = [
  // ── Accounting ──
  { kind: 'a3_wolterskluwer', displayName: 'A3 (Wolters Kluwer España)', category: 'Accounting', auth: 'oauth', baseURL: 'https://a3api.wolterskluwer.es/a3innuva-contabilidad/api', oauth: { authorizeUrl: 'https://login.wolterskluwer.eu/auth/core/connect/authorize', tokenUrl: 'https://login.wolterskluwer.eu/auth/core/connect/token', scopes: ['openid', 'offline_access', 'WK.ES.A3INNUVA.OINV.Access'], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 ES — Conectia program; also needs Ocp-Apim-Subscription-Key header
  { kind: 'cegid_loop', displayName: 'Cegid Loop', category: 'Accounting', auth: 'api_key', baseURL: 'https://api.cegid.com/loop-api-publiques', authScheme: 'header', authParam: 'x-apikey', risk: 'money', scope: 'workspace_only' }, // 🔶 FR — firm-activated; x-apikey = key+client-secret, plus Ocp-Apim-Subscription-Key header
  { kind: 'dinero', displayName: 'Dinero', category: 'Accounting', auth: 'oauth', baseURL: 'https://api.dinero.dk', oauth: { authorizeUrl: 'https://connect.visma.com/connect/authorize', tokenUrl: 'https://connect.visma.com/connect/token', scopes: ['dineropublicapi:read', 'dineropublicapi:write', 'offline_access'], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 DK — Visma Connect; write-scope approval gated
  { kind: 'e_conomic', displayName: 'e-conomic', category: 'Accounting', auth: 'api_key', baseURL: 'https://restapi.e-conomic.com', authScheme: 'header', authParam: 'X-AppSecretToken', risk: 'money', scope: 'workspace_only' }, // ✅ DK NO SE — NOTE: two-token scheme (X-AppSecretToken + X-AgreementGrantToken); agreement token sent via credential, descriptor carries the app-secret header

  // ── Accounting / CRM-Billing ──
  { kind: 'sellsy', displayName: 'Sellsy', category: 'Accounting', auth: 'oauth', baseURL: 'https://api.sellsy.com', oauth: { authorizeUrl: 'https://login.sellsy.com/oauth2/authorization', tokenUrl: 'https://login.sellsy.com/oauth2/access-tokens', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only' }, // ✅ FR — auth-code + PKCE

  // ── Accounting / ERP ──
  { kind: 'poweroffice_go', displayName: 'PowerOffice GO', category: 'Accounting', auth: 'oauth', baseURL: 'https://goapi.poweroffice.net', oauth: { authorizeUrl: 'https://goapi.poweroffice.net/OAuth/Token', tokenUrl: 'https://goapi.poweroffice.net/OAuth/Token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only' }, // ✅ NO — client-credentials (appKey/clientKey); also needs Ocp-Apim-Subscription-Key header
  { kind: 'teamsystem', displayName: 'TeamSystem', category: 'Accounting', auth: 'api_key', baseURL: 'https://api.crmincloud.it/api/v1', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // 🔶 IT — partner-gated family of product APIs (CRM in Cloud base; for invoicing recipes bind Fatture in Cloud); JWT bearer from /Auth/Login
  { kind: 'tripletex', displayName: 'Tripletex', category: 'Accounting', auth: 'basic', baseURL: 'https://api.tripletex.io/v2', risk: 'money', scope: 'workspace_only' }, // 🔶 NO — consumer-token approval gated; NOTE: session-token model (create session from consumer+employee tokens → session token used as the HTTP Basic password)

  // ── Accounting / Freelance invoicing (FR) ──
  { kind: 'tiime', displayName: 'Tiime', category: 'Accounting', auth: 'api_key', baseURL: 'https://chronos-api.tiime-apps.com/v1', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // 🔶 FR — partner credentials issued on request (publisher-only)

  // ── Accounting / invoicing ──
  { kind: 'moneybird', displayName: 'Moneybird', category: 'Accounting', auth: 'oauth', baseURL: 'https://moneybird.com/api/v2', oauth: { authorizeUrl: 'https://moneybird.com/oauth/authorize', tokenUrl: 'https://moneybird.com/oauth/token', scopes: ['sales_invoices', 'documents', 'bank'], offline: true }, risk: 'money', scope: 'workspace_only' }, // ✅ NL BE DE — administration_id is a path segment after the base
  { kind: 'quipu', displayName: 'Quipu', category: 'Accounting', auth: 'oauth', baseURL: 'https://getquipu.com', oauth: { authorizeUrl: 'https://getquipu.com/oauth/token', tokenUrl: 'https://getquipu.com/oauth/token', scopes: [], offline: false }, risk: 'money', scope: 'workspace_only' }, // ✅ ES — client-credentials; versioned content-type application/vnd.quipu.v1+json
  { kind: 'wfirma', displayName: 'wFirma', category: 'Accounting', auth: 'api_key', baseURL: 'https://api2.wfirma.pl', authScheme: 'header', authParam: 'accessKey', risk: 'money', scope: 'workspace_only' }, // 🔶 PL — appKey issued per integration; NOTE: triplet accessKey(header) + secretKey + appKey

  // ── Appointment booking ──
  { kind: 'shore', displayName: 'Shore', category: 'Appointment booking', auth: 'basic', baseURL: 'https://api.shore.com/v3', risk: 'data', scope: 'workspace_only' }, // ✅ DE AT CH — Basic: API key as username, no password
  { kind: 'phorest', displayName: 'Phorest', category: 'Appointment booking', auth: 'basic', baseURL: 'https://platform.phorest.com/third-party-api-server/api', risk: 'data', scope: 'workspace_only' }, // 🔶 IE GB DE ES FI FR US AU — Basic: username prefixed 'global/' + password supplied by Phorest

  // ── Banking-as-a-Service (embedded banking) ──
  { kind: 'swan', displayName: 'Swan', category: 'Banking', auth: 'oauth', baseURL: 'https://api.swan.io', oauth: { authorizeUrl: 'https://oauth.swan.io/oauth2/auth', tokenUrl: 'https://oauth.swan.io/oauth2/token', scopes: ['openid', 'offline'], offline: true }, graphql: true, risk: 'money', scope: 'workspace_only' }, // 🔶 FR DE ES NL IT EU — GraphQL BaaS (accounts/IBANs/cards/SEPA); free public sandbox

  // ── Benefits / Meal vouchers ──
  { kind: 'edenred', displayName: 'Edenred', category: 'Benefits / vouchers', auth: 'oauth', baseURL: 'https://directpayment.eu.edenred.io/v2', oauth: { authorizeUrl: 'https://sso.eu.edenred.io/connect/authorize', tokenUrl: 'https://sso.eu.edenred.io/connect/token', scopes: ['openid'], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 FR IT ES BE PL DE — Edenred Connect OIDC; PayTech/Nexus partner-gated; also needs Client-Id/Client-Secret headers
  { kind: 'swile', displayName: 'Swile', category: 'Benefits / vouchers', auth: 'oauth', baseURL: 'https://banking-api.swile.co', oauth: { authorizeUrl: 'https://directory.swile.co/oauth/authorize', tokenUrl: 'https://directory.swile.co/oauth/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 FR BR — titre-restaurant / benefits card; regulated payments API

  // ── Business banking (neobank) ──
  { kind: 'bunq', displayName: 'bunq', category: 'Banking', auth: 'api_key', baseURL: 'https://api.bunq.com/v1', authScheme: 'header', authParam: 'X-Bunq-Client-Authentication', risk: 'money', scope: 'workspace_only' }, // ✅ NL BE FR DE AT ES IT IE — NOTE: own-app API key requires a device-registration + session-token handshake; X-Bunq-Client-Authentication carries the session token

  // SKIPPED (no usable API): `planity` (❌ none — white-label module/iframe only) ·
  // `treatwell` (❓ partner-agreement, no self-serve OAuth) · `fresha` (❌ none —
  // affiliate portal, no public API) · `swile` placeholder grouping row (❓ — the
  // real `swile` voucher connector is emitted above).
];
