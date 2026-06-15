// WS-CONNECTORS-PLATFORM — generic credential-deriver registry.
//
// Several connector flows need to take a ONE-SHOT input (admin key, federation
// rule config, etc.) — perform an out-of-band setup operation against the
// provider — and return a long-lived workspace-scoped artifact that's safe to
// persist in the vault. This is the abstraction those flows share:
//
//   • OpenAI Admin-key → per-workspace project + service-account key
//     (Phase 5a, shipping today — admin key never persists; svc-acct does).
//   • Anthropic WIF rule setup
//     (Phase 5b future — federation rule config → rule reference for runtime
//      jwt-bearer exchange).
//   • Vertex WIF setup
//     (Phase 5b future — GCP workload identity pool + SA → federation ref
//      for runtime STS exchange + per-call cost labels).
//
// What's common across all three:
//   1. The user supplies a payload with secrets that MUST NOT persist (the
//      admin key, the customer's GCP SA credentials, etc.).
//   2. The backend performs a setup call against the provider.
//   3. The derived artifact (the svc-acct key, the federation ref, etc.) is
//      what we encrypt to the vault and reference in the binding.
//   4. The one-shot input is explicitly forgotten — try/finally zero, never
//      logged, never DB-written.
//
// The controller's ONE generic endpoint
// `POST /v1/workspaces/:id/connectors/:kind/derive { authMode, payload }`
// looks up the registered deriver for (kind, authMode), runs it, encrypts
// `result.payload` to the vault, creates an active binding. Adding a new
// derived flow = `registerDeriver(deriver)` + one frontend modal. No
// controller code grows.

import type { AuthMethod, ConnectorKind } from './types';

export interface DeriverContext {
  workspaceId: string;
  principalId: string;
}

export type DeriverFailureReason =
  | 'invalid_credential'           // provider rejected the one-shot input (401/403)
  | 'provider_unreachable'         // network/timeout
  | 'rate_limited'                 // 429
  | 'unexpected_provider_status'   // 4xx/5xx that doesn't fit the above
  | 'invalid_input'                // payload didn't match the deriver's schema
  | 'not_supported_yet';           // (kind, authMode) has no registered deriver

/** Result of a derive() call. Success → the derived `payload` (whatever shape
 *  the deriver produces — typically `{ apiKey, ... }` for downstream parity
 *  with the api_key vault format) plus an optional tier label. Failure → a
 *  structured reason the controller maps to HTTP 412/501/429 etc. */
export type DeriverResult<TPayload = Record<string, unknown>> =
  | { ok: true; payload: TPayload; tierDetected?: string }
  | { ok: false; reason: DeriverFailureReason; providerError?: string };

export interface CredentialDeriver<
  TInput = Record<string, unknown>,
  TPayload = Record<string, unknown>,
> {
  readonly kind: ConnectorKind;
  readonly authMode: AuthMethod;
  /** Run the provider-side setup. MUST NOT log/persist anything from `input`.
   *  Return the persistable artifact (`payload`) or a structured failure. */
  derive(input: TInput, ctx: DeriverContext): Promise<DeriverResult<TPayload>>;
}

// ── Registry ─────────────────────────────────────────────────────────────
// Keyed on `${kind}:${authMode}` — exactly one deriver per pair, the
// connector's authModes whitelist already gates which pairs are reachable
// (banned modes like anthropic+subscription have no deriver because the
// authModes whitelist rejects them at the controller layer first).
//
// Registration is side-effecting at module import. Connector sub-paths
// (e.g. modules/connectors/llm/index.ts) call registerDeriver() at the top
// of their own index when they import their deriver implementations.

const REGISTRY: Map<string, CredentialDeriver<any, any>> = new Map();

function keyOf(kind: ConnectorKind, authMode: AuthMethod): string {
  return `${kind}:${authMode}`;
}

export function registerDeriver(deriver: CredentialDeriver<any, any>): void {
  const k = keyOf(deriver.kind, deriver.authMode);
  if (REGISTRY.has(k)) {
    // A second registration is almost certainly a developer error (two
    // modules registered for the same pair). Fail loud at boot, not silently
    // overwrite.
    throw new Error(`[connectors] duplicate deriver registration for ${k}`);
  }
  REGISTRY.set(k, deriver);
}

export function getDeriver(kind: ConnectorKind, authMode: AuthMethod): CredentialDeriver<any, any> | undefined {
  return REGISTRY.get(keyOf(kind, authMode));
}

/** Test-only — clear the registry. NOT exported to runtime callers; used by
 *  the test:credential-derivers fixture to start from a clean slate. */
export function _resetDeriverRegistryForTests(): void {
  REGISTRY.clear();
}
