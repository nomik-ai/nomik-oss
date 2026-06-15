// Marketplace Tier EU-1a (first 22 of EU-360 §A.1 CRITICAL) — descriptor rows.
// Real official EU-provider APIs (REST/JSON passthrough). Sourced from
// docs/specs/EU-360-RECIPE-AND-CONNECTOR-GAP-2026-06-04.md §A.1 (document order,
// first 22 connector rows). Spread into MARKETPLACE_DESCRIPTORS by descriptors.ts.
// `// 🔶 gated` = real public API but partner/cert/production application required.
import type { ConnectorDescriptor } from './factory';

export const EU1A_DESCRIPTORS: readonly ConnectorDescriptor[] = [
  // — Accounting —
  { kind: 'lexware_office', displayName: 'Lexware Office (lexoffice)', category: 'Accounting', auth: 'api_key', baseURL: 'https://api.lexware.io', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // 🔶 gated — XL-plan-gated customer key. DE
  { kind: 'sevdesk', displayName: 'sevDesk', category: 'Accounting', auth: 'api_key', baseURL: 'https://api.sevdesk.de', authScheme: 'header', authParam: 'Authorization', risk: 'money', scope: 'workspace_only' }, // ✅ 32-char hex token, raw in Authorization. DE AT
  { kind: 'visma_eaccounting', displayName: 'Visma eAccounting (Spiris)', category: 'Accounting', auth: 'oauth', baseURL: 'https://eaccountingapi.vismaonline.com/v2', oauth: { authorizeUrl: 'https://identity.vismaonline.com/connect/authorize', tokenUrl: 'https://identity.vismaonline.com/connect/token', scopes: ['ea:api', 'ea:sales', 'ea:purchase', 'offline_access'], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — partner/cert required for production. SE NO DK FI NL

  // — Accounting (EU / France) —
  { kind: 'pennylane', displayName: 'Pennylane', category: 'Accounting', auth: 'oauth', baseURL: 'https://app.pennylane.com/api/external/v2', oauth: { authorizeUrl: 'https://app.pennylane.com/oauth/authorize', tokenUrl: 'https://app.pennylane.com/oauth/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — Partnerships team must register the app first. FR DE

  // — Accounting (Germany) —
  { kind: 'datev', displayName: 'DATEV', category: 'Accounting', auth: 'oauth', baseURL: 'https://api.datev.de', oauth: { authorizeUrl: 'https://login.datev.de/openid/authorize', tokenUrl: 'https://api.datev.de/token', scopes: ['openid'], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — every integration passes a formal DATEV review. DE AT

  // — Accounting / ERP —
  { kind: 'exact_online', displayName: 'Exact Online', category: 'Accounting / ERP', auth: 'oauth', baseURL: 'https://start.exactonline.nl/api/v1', oauth: { authorizeUrl: 'https://start.exactonline.nl/api/oauth2/auth', tokenUrl: 'https://start.exactonline.nl/api/oauth2/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — App Center registration; division-based. NL BE DE GB FR ES US
  { kind: 'fortnox', displayName: 'Fortnox', category: 'Accounting / ERP', auth: 'oauth', baseURL: 'https://api.fortnox.se/3', oauth: { authorizeUrl: 'https://apps.fortnox.se/oauth-v1/auth', tokenUrl: 'https://apps.fortnox.se/oauth-v1/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only' }, // ✅ self-serve (dev portal needs a Swedish org/personnummer). SE
  { kind: 'holded', displayName: 'Holded', category: 'Accounting / ERP', auth: 'api_key', baseURL: 'https://api.holded.com', authScheme: 'header', authParam: 'key', risk: 'money', scope: 'workspace_only' }, // ✅ self-serve static key in 'key' header. ES

  // — Accounting / invoicing —
  { kind: 'fakturownia', displayName: 'Fakturownia', category: 'Accounting / invoicing', auth: 'api_key', baseURL: 'https://{domain}.fakturownia.pl', authScheme: 'query', authParam: 'api_token', risk: 'money', scope: 'workspace_only' }, // ✅ per-tenant subdomain. PL  // per-tenant {domain}
  { kind: 'fatture_in_cloud', displayName: 'Fatture in Cloud', category: 'Accounting / invoicing', auth: 'oauth', baseURL: 'https://api-v2.fattureincloud.it', oauth: { authorizeUrl: 'https://api-v2.fattureincloud.it/oauth/authorize', tokenUrl: 'https://api-v2.fattureincloud.it/oauth/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only' }, // ✅ self-serve OAuth2 (auth-code/device). IT

  // — CPaaS messaging / SMS / voice / WhatsApp —
  { kind: 'messagebird', displayName: 'MessageBird (Bird)', category: 'CPaaS messaging', auth: 'api_key', baseURL: 'https://rest.messagebird.com', authScheme: 'header', authParam: 'Authorization', authPrefix: 'AccessKey ', risk: 'outbound', scope: 'workspace_only' }, // ✅ 'Authorization: AccessKey <key>'. NL FR DE ES IT BE PL GB

  // — Carrier (DE / global) —
  { kind: 'dhl', displayName: 'DHL (Parcel DE + Express MyDHL)', category: 'Carrier', auth: 'oauth', baseURL: 'https://api-eu.dhl.com', oauth: { authorizeUrl: 'https://api-eu.dhl.com/parcel/de/account/auth/ropc/v1/token', tokenUrl: 'https://api-eu.dhl.com/parcel/de/account/auth/ropc/v1/token', scopes: [], offline: false }, risk: 'outbound', scope: 'workspace_only' }, // 🔶 gated — production key requires approval; ROPC 2-legged token exchange. DE AT EU global

  // — Carrier (PL/EU parcel lockers) —
  { kind: 'inpost', displayName: 'InPost', category: 'Carrier', auth: 'oauth', baseURL: 'https://api-shipx-pl.easypack24.net/v1', oauth: { authorizeUrl: 'https://login.inpost-group.com/oauth/authorize', tokenUrl: 'https://login.inpost-group.com/oauth/token', scopes: [], offline: true }, risk: 'outbound', scope: 'workspace_only' }, // 🔶 gated — not fully self-serve, contract required; OAuth 2.1. PL UK IT ES FR PT NL BE

  // — Cloud telephony / business phone —
  { kind: 'ringover', displayName: 'Ringover', category: 'Cloud telephony', auth: 'api_key', baseURL: 'https://public-api.ringover.com/v2', authScheme: 'header', authParam: 'Authorization', risk: 'outbound', scope: 'workspace_only' }, // ✅ key raw in Authorization (no Bearer prefix). FR DE ES IT NL BE GB DK

  // — E-commerce platform —
  { kind: 'prestashop', displayName: 'PrestaShop', category: 'E-commerce', auth: 'basic', baseURL: 'https://{shop}/api', risk: 'data', scope: 'workspace_only' }, // ✅ per-store Basic (32-char webservice key as username, empty password). FR ES IT PL BE NL DE  // per-tenant {shop}

  // — E-invoicing / Italy SdI intermediary —
  { kind: 'acube_einvoicing', displayName: 'A-Cube (Italian e-invoicing API)', category: 'E-invoicing', auth: 'api_key', baseURL: 'https://api.acubeapi.com', authScheme: 'bearer', risk: 'outbound', scope: 'workspace_only' }, // ✅ self-serve sandbox; API key OR OAuth2 JWT bearer. IT

  // — E-invoicing / Peppol access point —
  { kind: 'storecove', displayName: 'Storecove', category: 'E-invoicing', auth: 'api_key', baseURL: 'https://api.storecove.com/api/v2', authScheme: 'bearer', risk: 'outbound', scope: 'workspace_only' }, // 🔶 gated — sandbox by request form, then self-mint key. NL BE DE FR ES IT PL RO

  // — E-invoicing / Poland clearance (government) —
  // SKIPPED: `ksef` — API verdict ❓ unknown (multi-step stateful government clearance: token→session→submit FA(3) XML→poll UPO; KSeF-1.0 tokens invalid in 2.0; no clean single-base REST + auth scheme to descriptor-ize).

  // — E-signature (eIDAS QTSP) —
  { kind: 'yousign', displayName: 'Yousign', category: 'E-signature', auth: 'api_key', baseURL: 'https://api.yousign.app/v3', authScheme: 'bearer', risk: 'outbound', scope: 'workspace_only' }, // ✅ self-serve Bearer API key; EU-wide eIDAS QTSP. FR DE ES IT NL BE PL

  // — Email marketing —
  { kind: 'brevo', displayName: 'Brevo (ex-Sendinblue)', category: 'Email marketing', auth: 'api_key', baseURL: 'https://api.brevo.com/v3', authScheme: 'header', authParam: 'api-key', risk: 'outbound', scope: 'workspace_only' }, // ✅ self-serve key in 'api-key' header. FR DE ES IT NL BE PL UK
];
