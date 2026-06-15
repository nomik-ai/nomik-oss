// WS4 Phase 1 — connector OAuth state token (HMAC-signed, tamper-evident).
//
// As of WS-SSO-V1 PR2 (2026-05-29) the HMAC + signature machinery lives in
// `@nomik/platform/oauth/state` so SSO sign-in can reuse the same primitive
// with its own secret. This file is now a thin **adapter** that:
//   - keeps the existing exported API (`mintOAuthState`, `verifyOAuthState`,
//     `OAuthStatePayload`, `SUBDOMAIN_REGEX`) so connector call sites do not
//     change;
//   - continues to load `CONNECTORS_OAUTH_STATE_SECRET` per-call (the original
//     behavior — distinct from the SSO secret);
//   - does NOT opt into the new Redis single-use enforcement (preserves the
//     "signature + TTL only" floor the connector flow has shipped since 2025;
//     upgrading the connectors to single-use is a separate decision tracked
//     in WS-SSO-V1 §11 follow-ups).
//
// Threat model + design notes carried over from the original file:
//   1) CSRF — bind state to the originating workspace + user; verify on
//      callback that the cookie principal matches the embedded principalId.
//   2) Tampering — HMAC-SHA256 with a process-wide secret; any mutation
//      breaks the signature.

import {
  loadOAuthSecret,
  mintState,
  verifyState,
} from '@nomik/platform';
import type { ConnectorKind } from './types';
import type { BindingScope } from './scopePolicy';

const TTL_MS = 5 * 60 * 1000;

export interface OAuthStatePayload {
  workspaceId: string;
  principalId: string;
  kind: ConnectorKind;
  /** 16-byte random nonce — guarantees state freshness via the embedded
   *  TTL. Single-use is NOT enforced for connector OAuth (see header). */
  nonce: string;
  /** Expiry as ms since epoch. */
  exp: number;
  /** Optional tenant-subdomain for providers whose OAuth lives under a
   *  customer-owned hostname (e.g. Zendesk: `<subdomain>.zendesk.com`). */
  subdomain?: string;
  /** CONNECTOR-PRINCIPAL-BINDING §6.1 — the scope chosen at install. Carried so
   *  the callback writes the right bound_principal_id. The decoder defaults a
   *  MISSING field to 'workspace' for one release cycle (absorbs state tokens
   *  already in flight at deploy; ~10-min TTL). HMAC shape is unchanged. */
  bindingScope: BindingScope;
  /** CONTEXT-GENESIS §7.1 staged scope — the EXACT OAuth scopes requested this round
   *  (e.g. just `gmail.metadata` for the fast pass, then `gmail.readonly` on escalation).
   *  Sealed here so the callback records on the binding precisely what was granted, and a
   *  later sweep clamps its reads against it. Optional + back-compat: a token minted without
   *  it (the default full-grant flow) leaves it undefined. */
  requestedScopes?: readonly string[];
}

/** Mint a signed state token. Opaque to the OAuth provider; we just need it
 *  back unchanged on the callback. */
export function mintOAuthState(opts: {
  workspaceId: string;
  principalId: string;
  kind: ConnectorKind;
  subdomain?: string;
  bindingScope: BindingScope;
  requestedScopes?: readonly string[];
}): string {
  const secret = loadOAuthSecret('CONNECTORS_OAUTH_STATE_SECRET');
  const payload: Omit<OAuthStatePayload, 'nonce' | 'exp'> = {
    workspaceId: opts.workspaceId,
    principalId: opts.principalId,
    kind: opts.kind,
    bindingScope: opts.bindingScope,
    ...(opts.subdomain ? { subdomain: opts.subdomain } : {}),
    ...(opts.requestedScopes && opts.requestedScopes.length ? { requestedScopes: opts.requestedScopes } : {}),
  };
  return mintState<typeof payload>(payload, { secret, ttlMs: TTL_MS }).token;
}

/** Verify a state token. Returns the payload on success or null on ANY
 *  failure (signature mismatch, tampered payload, expired, malformed). */
export function verifyOAuthState(state: string): OAuthStatePayload | null {
  const secret = loadOAuthSecret('CONNECTORS_OAUTH_STATE_SECRET');
  const parsed = verifyState<Omit<OAuthStatePayload, 'nonce' | 'exp'>>(state, { secret });
  if (!parsed) return null;
  // Per-field shape check beyond what the platform helper guarantees
  // (it only asserts `nonce` + `exp`; the connector-flavor fields are
  // enforced here).
  if (
    typeof (parsed as any).workspaceId !== 'string' ||
    typeof (parsed as any).principalId !== 'string' ||
    typeof (parsed as any).kind !== 'string'
  ) return null;
  if ((parsed as any).subdomain !== undefined && typeof (parsed as any).subdomain !== 'string') return null;
  // Staged scope (optional) — if present it must be a string[]; a malformed value is a tampered token.
  const rs = (parsed as any).requestedScopes;
  if (rs !== undefined && (!Array.isArray(rs) || rs.some((s: unknown) => typeof s !== 'string'))) return null;
  // One-cycle absorber: tokens minted before this field shipped default to
  // 'workspace' (the prior, only-possible behaviour). Remove the `?? 'workspace'`
  // a release after deploy; any other value is a tampered token → reject.
  const scope = (parsed as any).bindingScope ?? 'workspace';
  if (scope !== 'workspace' && scope !== 'principal') return null;
  (parsed as any).bindingScope = scope;
  return parsed as OAuthStatePayload;
}

/** Hostname-segment regex — RFC 1123 (alphanumeric + hyphen, can't start/end
 *  with hyphen, 1–63 chars). Used by the OAuth start route to validate the
 *  operator-input subdomain before encoding it into the state. */
export const SUBDOMAIN_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
