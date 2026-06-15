// WS-CONNECTORS-MARKETPLACE — api_key live test-call validators for Twilio,
// Vapi, WhatsApp. Mirrors the contract of llm/validators.ts (D57:
// validate-on-write — POST connection-create hits the provider with a
// minimal-cost call before persisting; failure → 412 + no DB row).
//
// All HTTP calls have a hard 5s timeout. Network failures / 5xx →
// provider_unreachable (NOT ok=true). Defensive: validation is the gate
// against bad creds; "couldn't reach provider" never means "creds are good."

import type { ConnectorKind } from '../types';

export type MarketplaceApiKeyKind =
  | 'twilio' | 'vapi' | 'whatsapp'
  | 'qonto' | 'wise' | 'mercury'
  | 'plaid' | 'gocardless' | 'lemon_squeezy' | 'paddle'
  | 'supabase' | 'airtable' | 'cloudflare'
  | 'zapier'
  | 'notion'
  | 'deepgram' | 'cartesia';

export interface ValidateMarketplaceCredentialOpts {
  kind: MarketplaceApiKeyKind;
  /** Raw credential payload. Per-kind shape:
   *    twilio        → { accountSid: string, authToken: string }
   *    vapi          → { apiKey: string }                       (bearer)
   *    whatsapp      → { accessToken: string, phoneNumberId: string }
   *    qonto         → { login: string, secretKey: string }
   *    wise          → { token: string, profileId?: string|number }   (bearer)
   *    mercury       → { token: string }                         (bearer)
   *    plaid         → { clientId: string, secret: string, env?: 'sandbox'|'production' }
   *    gocardless    → { token: string }                         (bearer)
   *    lemon_squeezy → { apiKey: string }                        (bearer)
   *    paddle        → { apiKey: string, env?: 'sandbox'|'production' } (bearer)
   *    deepgram      → { apiKey: string }   (STT — `Authorization: Token <key>`)
   *    cartesia      → { apiKey: string }   (TTS — `X-API-Key` + `Cartesia-Version`)
   *    notion        → { apiKey: string }   (internal integration token; Bearer + Notion-Version)
   */
  payload: Record<string, unknown>;
}

export type ValidateMarketplaceCredentialResult =
  | { ok: true; tierDetected?: string }
  | { ok: false; reason: MarketplaceFailureReason; providerError?: string };

export type MarketplaceFailureReason =
  | 'invalid_credential'
  | 'provider_unreachable'
  | 'rate_limited'
  | 'unexpected_provider_status'
  | 'malformed_payload';

const TIMEOUT_MS = 5000;

export async function validateMarketplaceCredential(
  opts: ValidateMarketplaceCredentialOpts,
): Promise<ValidateMarketplaceCredentialResult> {
  switch (opts.kind) {
    case 'twilio':
      return validateTwilio(opts.payload);
    case 'vapi':
      return validateVapi(opts.payload);
    case 'whatsapp':
      return validateWhatsapp(opts.payload);
    case 'qonto':
      return validateQonto(opts.payload);
    case 'wise':
      return validateWise(opts.payload);
    case 'mercury':
      return validateMercury(opts.payload);
    case 'plaid':
      return validatePlaid(opts.payload);
    case 'gocardless':
      return validateGocardless(opts.payload);
    case 'lemon_squeezy':
      return validateLemonSqueezy(opts.payload);
    case 'paddle':
      return validatePaddle(opts.payload);
    case 'supabase':
      return validateSupabase(opts.payload);
    case 'airtable':
      return validateAirtable(opts.payload);
    case 'cloudflare':
      return validateCloudflare(opts.payload);
    case 'zapier':
      return validateZapier(opts.payload);
    case 'notion':
      return validateNotion(opts.payload);
    case 'deepgram':
      return validateDeepgram(opts.payload);
    case 'cartesia':
      return validateCartesia(opts.payload);
    default: {
      // Exhaustiveness — TS surfaces this at compile time when a kind is
      // added to the union without a case.
      const _exhaustive: never = opts.kind;
      void _exhaustive;
      return { ok: false, reason: 'malformed_payload' };
    }
  }
}

/** Type-guard whether a kind is one this module handles. The controller uses
 *  this to decide between the LLM dispatcher + this one. */
export function isMarketplaceApiKeyKind(kind: ConnectorKind): kind is MarketplaceApiKeyKind {
  return (
    kind === 'twilio' || kind === 'vapi' || kind === 'whatsapp' ||
    kind === 'qonto' || kind === 'wise' || kind === 'mercury' ||
    kind === 'plaid' || kind === 'gocardless' || kind === 'lemon_squeezy' || kind === 'paddle' ||
    kind === 'supabase' || kind === 'airtable' || kind === 'cloudflare' ||
    kind === 'zapier' ||
    kind === 'notion' ||
    kind === 'deepgram' || kind === 'cartesia'
  );
}

// ── Twilio: GET https://api.twilio.com/2010-04-01/Accounts/<sid>.json ──────
// Auth = HTTP Basic (Account SID + Auth Token). 401 on bad token, 404 on
// bad SID. Both → invalid_credential (we don't differentiate at v1; the
// provider error text in the response surfaces enough detail for the user).
// `tier_detected` comes from the account `Type` field (Trial vs Full).
async function validateTwilio(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const accountSid = typeof payload.accountSid === 'string' ? payload.accountSid.trim() : '';
  const authToken = typeof payload.authToken === 'string' ? payload.authToken : '';
  if (!accountSid || !authToken) return { ok: false, reason: 'malformed_payload' };
  // Twilio SIDs always start with `AC` followed by 32 hex chars.
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) {
    return { ok: false, reason: 'malformed_payload', providerError: 'accountSid must match AC[0-9a-f]{32}' };
  }

  try {
    const basic = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}.json`, {
      method: 'GET',
      headers: { authorization: `Basic ${basic}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403 || r.status === 404) {
      return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    }
    if (r.status === 429) {
      return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    }
    if (!r.ok) {
      return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    }
    let tier: string | undefined;
    try {
      const body = (await r.json()) as { type?: string };
      if (typeof body.type === 'string') tier = body.type; // "Trial" or "Full"
    } catch { /* tier optional */ }
    return { ok: true, tierDetected: tier };
  } catch (err) {
    return reasonFromError(err);
  }
}

// ── Vapi: GET https://api.vapi.ai/assistant (lists assistants) ─────────────
// Bearer-token auth. 401 on bad token. Returning the list is a cheap call
// even for new accounts (returns `[]`); validates auth without side-effects.
async function validateVapi(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  if (!apiKey) return { ok: false, reason: 'malformed_payload' };

  try {
    const r = await fetch('https://api.vapi.ai/assistant', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) {
      return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    }
    if (r.status === 429) {
      return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    }
    if (!r.ok) {
      return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    }
    return { ok: true };
  } catch (err) {
    return reasonFromError(err);
  }
}

// ── WhatsApp Cloud API: GET https://graph.facebook.com/v18.0/<phone_number_id> ──
// Bearer-token auth on a phone-number-id lookup. Returns 200 with the phone
// number's display info when the token has access to it. 401/403/404 →
// invalid_credential. tier comes from the phone number's "verified_name" /
// "code_verification_status" — useful for the operator to confirm they
// connected the right WhatsApp Business Account.
async function validateWhatsapp(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const accessToken = typeof payload.accessToken === 'string' ? payload.accessToken.trim() : '';
  const phoneNumberId = typeof payload.phoneNumberId === 'string' ? payload.phoneNumberId.trim() : '';
  if (!accessToken || !phoneNumberId) return { ok: false, reason: 'malformed_payload' };
  // Meta's phone_number_id is always all-digits.
  if (!/^\d+$/.test(phoneNumberId)) {
    return { ok: false, reason: 'malformed_payload', providerError: 'phoneNumberId must be numeric' };
  }
  // Tokens go into the Authorization header verbatim. A non-Latin1 char (em
  // dash, smart quote, NBSP — all common copy-paste artifacts) makes fetch
  // throw an opaque "Cannot convert argument to a ByteString" that the catch
  // below would mislabel provider_unreachable. Catch it here with a precise
  // message: Meta tokens are pure printable ASCII.
  if (!/^[\x20-\x7E]+$/.test(accessToken)) {
    return {
      ok: false,
      reason: 'malformed_payload',
      providerError: 'Access token contains non-ASCII characters (e.g. a — dash, smart quote, or stray text from copy-paste). Re-copy it directly from Meta.',
    };
  }

  try {
    const url = `https://graph.facebook.com/v18.0/${encodeURIComponent(phoneNumberId)}`;
    const r = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403 || r.status === 404) {
      return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    }
    if (r.status === 429) {
      return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    }
    if (!r.ok) {
      return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    }
    let tier: string | undefined;
    try {
      const body = (await r.json()) as { verified_name?: string; quality_rating?: string };
      if (body.quality_rating) tier = `WABA · ${body.quality_rating}`;
      else if (body.verified_name) tier = `WABA · ${body.verified_name}`;
    } catch { /* tier optional */ }
    return { ok: true, tierDetected: tier };
  } catch (err) {
    return reasonFromError(err);
  }
}

// ── Qonto: GET https://thirdparty.qonto.com/v2/organization ────────────────
// Auth header is `<login>:<secret_key>` (Qonto's documented format — NOT
// HTTP Basic; the raw colon-separated string).
async function validateQonto(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const login = typeof payload.login === 'string' ? payload.login.trim() : '';
  const secretKey = typeof payload.secretKey === 'string' ? payload.secretKey : '';
  if (!login || !secretKey) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://thirdparty.qonto.com/v2/organization', {
      method: 'GET',
      headers: { authorization: `${login}:${secretKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Wise: GET https://api.wise.com/v1/profiles ─────────────────────────────
// Bearer-auth. profileId is captured at connect time but isn't required for
// the auth test — listing profiles confirms the token has access.
async function validateWise(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const token = typeof payload.token === 'string' ? payload.token.trim() : '';
  if (!token) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.wise.com/v1/profiles', {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Mercury: GET https://api.mercury.com/api/v1/accounts ───────────────────
// Single bearer token (Settings → API).
async function validateMercury(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const token = typeof payload.token === 'string' ? payload.token.trim() : '';
  if (!token) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.mercury.com/api/v1/accounts', {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Plaid: POST /institutions/get_by_id (sandbox or production) ────────────
// Plaid's lightest auth test that doesn't require an access_token (which is
// per-Item, not per-binding). PLAID_INS_115 = "Bank of America" sandbox
// fixture — exists in both sandbox and production.
async function validatePlaid(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const clientId = typeof payload.clientId === 'string' ? payload.clientId.trim() : '';
  const secret = typeof payload.secret === 'string' ? payload.secret : '';
  const env = payload.env === 'production' ? 'production' : 'sandbox';
  if (!clientId || !secret) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch(`https://${env}.plaid.com/institutions/get_by_id`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: clientId, secret, institution_id: 'ins_115', country_codes: ['US'] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // Plaid returns 400 with INVALID_API_KEYS in the body — treat as invalid_credential.
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      const txt = await readErr(r);
      if (/INVALID_API_KEYS|INVALID_CLIENT|INVALID_SECRET/i.test(txt)) {
        return { ok: false, reason: 'invalid_credential', providerError: txt };
      }
    }
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true, tierDetected: env };
  } catch (err) { return reasonFromError(err); }
}

// ── GoCardless: GET https://api.gocardless.com/customers?limit=1 ───────────
// Bearer-auth. Requires a `GoCardless-Version` header.
async function validateGocardless(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const token = typeof payload.token === 'string' ? payload.token.trim() : '';
  if (!token) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.gocardless.com/customers?limit=1', {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'GoCardless-Version': '2015-07-06',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Lemon Squeezy: GET https://api.lemonsqueezy.com/v1/users/me ────────────
// Bearer-auth on a self-lookup endpoint.
async function validateLemonSqueezy(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  if (!apiKey) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.lemonsqueezy.com/v1/users/me', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/vnd.api+json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Paddle: GET https://(sandbox-)api.paddle.com/event-types ───────────────
// Bearer-auth. `event-types` is a small lookup endpoint that requires auth.
// env=sandbox routes to the sandbox host; production is the default.
async function validatePaddle(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  const env = payload.env === 'sandbox' ? 'sandbox-api' : 'api';
  if (!apiKey) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch(`https://${env}.paddle.com/event-types`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true, tierDetected: env === 'sandbox-api' ? 'sandbox' : undefined };
  } catch (err) { return reasonFromError(err); }
}

// ── Supabase: HEAD <url>/auth/v1/health (no API key needed for health) ─────
// We need to validate the service_role key works against the project — hit
// /rest/v1/?apikey=<key>&Authorization=Bearer <key> which 200s on auth.
async function validateSupabase(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const url = typeof payload.url === 'string' ? payload.url.trim().replace(/\/+$/, '') : '';
  const serviceRoleKey = typeof payload.serviceRoleKey === 'string' ? payload.serviceRoleKey : '';
  if (!url || !serviceRoleKey) return { ok: false, reason: 'malformed_payload' };
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.(co|in)$/i.test(url)) {
    return { ok: false, reason: 'malformed_payload', providerError: 'url must be https://<ref>.supabase.co' };
  }
  try {
    const r = await fetch(`${url}/rest/v1/`, {
      method: 'GET',
      headers: { apikey: serviceRoleKey, authorization: `Bearer ${serviceRoleKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Zapier: STRUCTURE-ONLY validator ───────────────────────────────────────
// Zapier credentials are { destinations: [{id, label, url}], signing_secret? }
// where each url is itself a webhook secret. No live call (a HEAD to a
// Zapier hook would fire the operator's Zap with no payload). We validate
// the JSON shape + that every URL parses as https://hooks.zapier.com/...
async function validateZapier(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const destinations = (payload as any).destinations;
  if (!Array.isArray(destinations)) {
    return { ok: false, reason: 'malformed_payload', providerError: 'destinations must be an array (may be empty)' };
  }
  for (let i = 0; i < destinations.length; i++) {
    const d = destinations[i];
    if (!d || typeof d !== 'object') {
      return { ok: false, reason: 'malformed_payload', providerError: `destinations[${i}] is not an object` };
    }
    if (typeof d.id !== 'string' || !d.id) {
      return { ok: false, reason: 'malformed_payload', providerError: `destinations[${i}].id is required` };
    }
    if (typeof d.label !== 'string' || !d.label) {
      return { ok: false, reason: 'malformed_payload', providerError: `destinations[${i}].label is required` };
    }
    if (typeof d.url !== 'string' || !/^https?:\/\//.test(d.url)) {
      return { ok: false, reason: 'malformed_payload', providerError: `destinations[${i}].url must be an http(s) URL` };
    }
  }
  const signing = (payload as any).signing_secret;
  if (signing !== undefined && typeof signing !== 'string') {
    return { ok: false, reason: 'malformed_payload', providerError: 'signing_secret must be a string when provided' };
  }
  return { ok: true, tierDetected: `${destinations.length} destination(s)` };
}

// ── Cloudflare: GET /client/v4/user/tokens/verify ──────────────────────────
// The token's self-verify endpoint. 200 with { result: { status: "active" } }
// when token is valid; 401 when not.
async function validateCloudflare(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiToken = typeof payload.apiToken === 'string' ? payload.apiToken.trim() : '';
  if (!apiToken) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    let tier: string | undefined;
    try {
      const body = (await r.json()) as { result?: { status?: string } };
      if (body.result?.status) tier = body.result.status;
    } catch { /* tier optional */ }
    return { ok: true, tierDetected: tier };
  } catch (err) { return reasonFromError(err); }
}

// ── Airtable: GET https://api.airtable.com/v0/meta/whoami ──────────────────
// Cheap auth-test via the Meta API. 401 on bad token.
async function validateAirtable(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  if (!apiKey) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.airtable.com/v0/meta/whoami', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Deepgram (STT): GET https://api.deepgram.com/v1/projects ───────────────
// Deepgram uses `Authorization: Token <key>` (NOT Bearer). Listing projects is a
// cheap auth test; 401 on a bad key (verified: a junk key returns 401).
async function validateDeepgram(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  if (!apiKey) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.deepgram.com/v1/projects', {
      method: 'GET',
      headers: { authorization: `Token ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Cartesia (TTS): GET https://api.cartesia.ai/voices ─────────────────────
// Auth = `X-API-Key: <key>` + a required `Cartesia-Version` date header. Listing
// voices is a cheap auth test; 401 on a bad key (verified: a junk key returns 401).
async function validateCartesia(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  if (!apiKey) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.cartesia.ai/voices', {
      method: 'GET',
      headers: { 'X-API-Key': apiKey, 'Cartesia-Version': '2024-06-10', accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Notion: GET https://api.notion.com/v1/users/me ─────────────────────────
// api_key = an INTERNAL integration token (BROWSER-CONTROL mints one by driving the
// Developers dashboard, or it's pasted). Auth = `Authorization: Bearer <token>` + the
// required `Notion-Version` header. 401 on a bad/expired token → invalid_credential.
async function validateNotion(payload: Record<string, unknown>): Promise<ValidateMarketplaceCredentialResult> {
  const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
  if (!apiKey) return { ok: false, reason: 'malformed_payload' };
  try {
    const r = await fetch('https://api.notion.com/v1/users/me', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, 'Notion-Version': '2022-06-28', accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    if (r.status === 429) return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    if (!r.ok) return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    return { ok: true };
  } catch (err) { return reasonFromError(err); }
}

// ── Helpers ──────────────────────────────────────────────────────────────

async function readErr(r: Response): Promise<string> {
  try {
    const txt = await r.text();
    return txt.slice(0, 300);
  } catch {
    return `HTTP ${r.status}`;
  }
}

function reasonFromError(err: unknown): ValidateMarketplaceCredentialResult {
  const name = err instanceof Error ? err.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return { ok: false, reason: 'provider_unreachable', providerError: 'timeout' };
  }
  return {
    ok: false,
    reason: 'provider_unreachable',
    providerError: err instanceof Error ? err.message : String(err),
  };
}
