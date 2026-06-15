// Marketplace Tier EU-2c (rows 47–69 of EU-360 §A.2 HIGH) — descriptor rows.
// Real official EU-provider APIs (REST/JSON passthrough). Sourced from
// docs/specs/EU-360-RECIPE-AND-CONNECTOR-GAP-2026-06-04.md §A.2 (document order,
// connector rows 47–69). Spread into MARKETPLACE_DESCRIPTORS by descriptors.ts.
// `// 🔶 gated` = real public API but partner/cert/production application required.
// `// ✅` = genuinely self-serve credentials.
import type { ConnectorDescriptor } from './factory';

export const EU2C_DESCRIPTORS: readonly ConnectorDescriptor[] = [
  // — E-government identity (FR national eID) —
  { kind: 'franceconnect', displayName: 'FranceConnect / FranceConnect+', category: 'E-government identity', auth: 'oauth', baseURL: 'https://app.franceconnect.gouv.fr/api/v1', oauth: { authorizeUrl: 'https://app.franceconnect.gouv.fr/api/v1/authorize', tokenUrl: 'https://app.franceconnect.gouv.fr/api/v1/token', scopes: ['openid', 'identite_pivot'], offline: false }, risk: 'access', scope: 'workspace_only' }, // 🔶 gated — partner-portal registration + ES256 key pair required. FR

  // — E-invoicing (SDI) / compliance —
  { kind: 'aruba_einvoicing', displayName: 'Aruba Fatturazione Elettronica', category: 'E-invoicing', auth: 'api_key', baseURL: 'https://ws.fatturazioneelettronica.aruba.it', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // ✅ self-serve — username+password → Bearer via /auth/signin. IT

  // — E-invoicing (compliance) —
  { kind: 'peppol_access_point', displayName: 'Peppol / e-invoicing access point', category: 'E-invoicing', auth: 'api_key', baseURL: 'https://{access_point_host}', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // ✅ self-serve via a certified Access Point. FR DE IT ES NL BE PL SE  // per-tenant {access_point_host}

  // — E-invoicing (national CTC) —
  { kind: 'aruba_einvoice_it', displayName: 'Aruba Fatturazione Elettronica (Italy SDI)', category: 'E-invoicing', auth: 'oauth', baseURL: 'https://ws.fatturazioneelettronica.aruba.it', oauth: { authorizeUrl: 'https://ws.fatturazioneelettronica.aruba.it/auth/signin', tokenUrl: 'https://ws.fatturazioneelettronica.aruba.it/auth/signin', scopes: [], offline: false }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — Premium-account-gated; signin returns ~30min bearer. IT
  { kind: 'chorus_pro_fr', displayName: 'France PDP / Chorus Pro (e-invoicing)', category: 'E-invoicing', auth: 'oauth', baseURL: 'https://api.piste.gouv.fr/cpro', oauth: { authorizeUrl: 'https://oauth.piste.gouv.fr/api/oauth/token', tokenUrl: 'https://oauth.piste.gouv.fr/api/oauth/token', scopes: [], offline: false }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — PISTE client_credentials + Chorus Pro technical account. FR
  { kind: 'ksef_pl', displayName: 'Poland KSeF (Krajowy System e-Faktur)', category: 'E-invoicing', auth: 'api_key', baseURL: 'https://ksef.mf.gov.pl/api', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // 🔶 gated — KSeF authorization token from qualified signature/seal. PL

  // — E-invoicing + VAT/CTC reporting —
  { kind: 'avalara_einvoicing', displayName: 'Avalara E-Invoicing & Live Reporting (ELR)', category: 'E-invoicing', auth: 'oauth', baseURL: 'https://api.avalara.com/einvoicing', oauth: { authorizeUrl: 'https://identity.avalara.com/connect/token', tokenUrl: 'https://identity.avalara.com/connect/token', scopes: [], offline: false }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — OAuth2 client_id/secret → bearer. pan-EU FR DE ES IT PL RO PT

  // — E-invoicing / France B2G —
  { kind: 'chorus_pro', displayName: 'Chorus Pro (French B2G portal)', category: 'E-invoicing', auth: 'oauth', baseURL: 'https://api.piste.gouv.fr/cpro', oauth: { authorizeUrl: 'https://oauth.piste.gouv.fr/api/oauth/token', tokenUrl: 'https://oauth.piste.gouv.fr/api/oauth/token', scopes: [], offline: false }, risk: 'money', scope: 'workspace_only' }, // ✅ self-serve PISTE registration + Chorus Pro technical account. FR

  // — E-invoicing / France approved platform (PA, ex-PDP) —
  { kind: 'docaposte_seres_pa', displayName: 'Docaposte / SERES (Plateforme Agréée)', category: 'E-invoicing', auth: 'api_key', baseURL: 'https://{pa_host}', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // 🔶 gated — credentials issued per PA contract. FR  // per-tenant {pa_host}

  // — E-invoicing / Peppol access point —
  { kind: 'qvalia', displayName: 'Qvalia', category: 'E-invoicing', auth: 'api_key', baseURL: 'https://api.qvalia.com', authScheme: 'bearer', risk: 'money', scope: 'workspace_only' }, // 🔶 gated — separate prod/test keys + base URLs (not self-mint). SE NO FI DK NL BE FR DE

  // — E-invoicing / global Peppol & CTC network —
  { kind: 'pagero', displayName: 'Pagero (Unifiedpost group)', category: 'E-invoicing', auth: 'oauth', baseURL: 'https://api.pagero.com', oauth: { authorizeUrl: 'https://login.pagero.com/connect/token', tokenUrl: 'https://login.pagero.com/connect/token', scopes: [], offline: false }, risk: 'money', scope: 'workspace_only' }, // 🔶 gated — client_id/secret issued by Pagero to network partners. SE NO DK FI FR DE ES IT

  // — E-signature (eIDAS QTSP) —
  { kind: 'skribble', displayName: 'Skribble', category: 'E-signature', auth: 'api_key', baseURL: 'https://api.skribble.com/v2', authScheme: 'bearer', risk: 'outbound', scope: 'workspace_only' }, // ✅ self-serve — immediate free demo API key. DE AT CH FR NL BE IT ES
  { kind: 'universign', displayName: 'Universign (Signaturit Group)', category: 'E-signature', auth: 'api_key', baseURL: 'https://api.universign.com', authScheme: 'bearer', risk: 'outbound', scope: 'workspace_only' }, // ✅ self-serve — Bearer (or Basic with key as username). FR ES EU

  // — E-signature + eID (Nordics) —
  { kind: 'scrive', displayName: 'Scrive eSign + eID Hub', category: 'E-signature', auth: 'oauth', baseURL: 'https://scrive.com/api/v2', oauth: { authorizeUrl: 'https://scrive.com/oauth/authorization', tokenUrl: 'https://scrive.com/oauth/access_token', scopes: [], offline: true }, risk: 'outbound', scope: 'workspace_only' }, // ✅ self-serve eSign (eID Hub itself is gated). SE NO DK FI EU

  // — Email marketing —
  { kind: 'mailjet', displayName: 'Mailjet', category: 'Email marketing', auth: 'basic', baseURL: 'https://api.mailjet.com/v3', risk: 'outbound', scope: 'workspace_only' }, // ✅ self-serve — Basic: API Key = username, Secret Key = password. FR DE ES IT NL BE SE DK

  // — Field service (FSM) —
  { kind: 'organilog', displayName: 'Organilog', category: 'Field service', auth: 'api_key', baseURL: 'https://api.organilog.com', authScheme: 'bearer', risk: 'data', scope: 'workspace_only' }, // 🔶 gated — private key issued per Business-plan account. FR
  { kind: 'synchroteam', displayName: 'Synchroteam', category: 'Field service', auth: 'basic', baseURL: 'https://www.synchroteam.com/api/v3', risk: 'data', scope: 'workspace_only' }, // ✅ self-serve — Basic base64 of 'domain:apikey'. FR DE ES IT NL BE PL UK

  // — Fundraising / nonprofit —
  { kind: 'iraiser', displayName: 'iRaiser (Community Fundraising Platform / Kentaa)', category: 'Fundraising', auth: 'api_key', baseURL: 'https://api.kentaa.nl/v1', authScheme: 'header', authParam: 'X-Api-Key', risk: 'money', scope: 'workspace_only' }, // ✅ self-serve — X-Api-Key created in-product. FR NL BE DE ES IT SE DK

  // — GDPR consent management (CMP) —
  { kind: 'didomi', displayName: 'Didomi', category: 'GDPR consent management', auth: 'api_key', baseURL: 'https://api.didomi.io', authScheme: 'bearer', risk: 'access', scope: 'workspace_only' }, // 🔶 gated — api_key+secret from Console → short-lived JWT via POST /v1/sessions. FR DE ES IT NL BE PL EU

  // — KYC / Identity verification —
  // SKIPPED: `sumsub` (§A.2 row 68) — already registered in tier4e.ts; a second
  // descriptor with the same kind would collide in MARKETPLACE_DESCRIPTORS.
  { kind: 'veriff', displayName: 'Veriff', category: 'KYC / identity', auth: 'api_key', baseURL: 'https://stationapi.veriff.com/v1', authScheme: 'header', authParam: 'x-auth-client', risk: 'access', scope: 'workspace_only' }, // ✅ self-serve — x-auth-client public key + x-hmac-signature (HMAC-SHA256). EE FR DE ES IT NL PL EU
];
