// WS-CONNECTORS Phase E + Tier 2.2 — Google Workspace inbound webhook helpers.
//
// Google delivers push notifications via Pub/Sub. The wire format is a
// Pub/Sub Push: HTTP POST with JSON body `{ message: { data: <b64-json>,
// attributes, messageId, publishTime }, subscription }`. Auth is via a
// bearer JWT in the Authorization header — Google signs it with its
// rotating key set; we verify against `https://www.googleapis.com/oauth2/
// v3/certs` (the OAuth2 v3 certs endpoint that backs all Google-issued
// tokens including Pub/Sub push tokens).
//
// Tier 2.2 (this commit) replaces the previous structural-only check with
// cryptographic verification via the shared webhooks/jwks helper:
//   - JWKS fetched + cached at module scope (10-min TTL, rotation aware)
//   - Standard claim validation (iss, aud, exp, nbf)
//   - Returns false on any verify failure → receiver maps to 401 + audit row

import type { EventClass } from '@nomik/platform/events';
import { verifyRemoteJwt } from '../../webhooks/jwks';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
// Google's issuer claim takes one of these two forms depending on the
// token-mint path. Both are valid; pass the union to jose.
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export async function verifyGoogleWorkspaceSignature(
  authorizationHeader: string,
  configuredAudience: string,
): Promise<boolean> {
  if (!authorizationHeader || !configuredAudience) return false;
  if (!authorizationHeader.startsWith('Bearer ')) return false;
  const jwt = authorizationHeader.slice(7);
  const payload = await verifyRemoteJwt(jwt, {
    jwksUrl: GOOGLE_JWKS_URL,
    issuer: GOOGLE_ISSUERS,
    audience: configuredAudience,
  });
  return payload !== null;
}

/** Pub/Sub messages decode their `data` field (base64) to per-source events.
 *  For Gmail push: { emailAddress, historyId }; for Calendar: { resourceUri,
 *  resourceState }; for Drive: { fileId, kind }. */
export function classifyGoogleWorkspaceEvent(decodedData: { emailAddress?: string; historyId?: string; resourceState?: string; eventType?: string }): { class: EventClass; reason: string } {
  // Gmail new inbound mail → mention.
  if (decodedData.emailAddress && decodedData.historyId) {
    return { class: 'mention', reason: 'gmail_history_advance' };
  }
  // Calendar push: resourceState = 'sync' (initial) or 'exists' (change).
  if (decodedData.resourceState === 'exists') {
    return { class: 'routine', reason: 'calendar_change' };
  }
  if (decodedData.resourceState === 'sync') {
    return { class: 'routine', reason: 'calendar_sync' };
  }
  return { class: 'routine', reason: 'unmapped' };
}
