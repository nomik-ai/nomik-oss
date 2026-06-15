// 🔵 PRODUCTION — connector document DELIVER-contract (real + mock).
//
// Operator rule (2026-06-04): "download ok but not read — the SERVER delivers the
// file, the AGENT reads it." So a doc-bearing connector action returns this payload
// (metadata + a fetch url), NEVER the file's content. The agent-side tool
// (mcp-agent-server/connectors-registry.js) sees `{documentId, filename, url}` in the
// result, fetches the url with the agent's token, writes the bytes to the sandbox FS,
// and the agent reads them with its own tools (pdftotext/awk/jq/unzip/OCR).
//
// The mock plane (provider-cloud simulators) returns the same shape pointing at
// the mock dev byte-route; the REAL plane returns it pointing at the byte-route below,
// whose handler re-dispatches the connector's own SDK byte-fetch (e.g. Drive
// files.get?alt=media) to stream the real bytes. One shape, both planes, one agent path.

import { loadOAuthSecret, mintState, verifyState } from '@nomik/platform';
import type { ConnectorKind } from './types';
import { isPassthroughReadVerb } from './risk';

// The byte-route re-dispatches the embedded SDK byte-fetch WITHOUT the Action
// Gate ("read-gate-bypass"). Two independent server-side controls keep that from
// becoming a money/destructive escape hatch:
//   1) HMAC signature — the ref is a signed token (same primitive + secret as
//      oauthState.ts), so the byte-route only accepts a SERVER-MINTED ref. A
//      hand-rolled / tampered ref fails verifyState → decode returns null.
//   2) Read-verb constraint — even a validly-signed ref must name a pure read
//      SDK method (isPassthroughReadVerb); a write/destructive verb is rejected.
// The ref TTL is generous because a delivered document url may be fetched well
// after the action returned (the agent writes the bytes to the sandbox first).
const DOCUMENT_REF_TTL_MS = 60 * 60 * 1000; // 1h

/** The deliver-contract payload — what a doc-bearing connector action returns.
 *  Metadata + a fetch url; NEVER the file's content (the agent reads it). */
export interface ConnectorDocumentPayload {
  readonly documentId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly url: string;
}

/** How the byte-route re-fetches the real bytes: the connector's own passthrough
 *  action + the SDK method/params that return the raw file bytes (e.g. drive_api +
 *  files.get {fileId, alt:'media'}). Re-dispatched server-side through the normal
 *  connector dispatch (credential-resolve + read-gate-bypass), so no per-route
 *  credential plumbing. */
export interface DocumentFetchSpec {
  readonly action: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** Signed ref carried as the `documentId` + in the byte-route path. Wire form is
 *  the HMAC token from @nomik/platform (`payload.signature`), so it is BOTH a
 *  security boundary (only a server-minted ref verifies) AND scope-checked: the
 *  byte-route additionally re-checks binding scope (ConnectionResolver) + RLS for
 *  the acting principal. Encodes the bindingId + the SDK byte-fetch to re-run. */
export interface DocumentRef {
  readonly kind: ConnectorKind;
  readonly bindingId: string;
  readonly fetch: DocumentFetchSpec;
}

function documentRefSecret(): Buffer {
  // Reuse the connector OAuth-state HMAC anchor — same per-env secret pattern,
  // no new env var to provision. Production refuses to boot without a ≥32-char
  // value (loadOAuthSecret enforces).
  return loadOAuthSecret('CONNECTORS_OAUTH_STATE_SECRET');
}

/** Sign the ref into an opaque HMAC token. Only a token minted here verifies on
 *  the byte-route, so an agent cannot hand-craft a ref to a binding/method it
 *  was never delivered. */
export function encodeDocumentRef(ref: DocumentRef): string {
  return mintState<DocumentRef>(ref, { secret: documentRefSecret(), ttlMs: DOCUMENT_REF_TTL_MS }).token;
}

/** Verify + decode a signed ref. Returns null on ANY failure (bad signature,
 *  tampered/expired token, malformed shape) OR if the embedded SDK method is not
 *  a pure read verb — the byte-route bypasses the Action Gate, so it must never
 *  re-run a write/destructive method even with a valid signature. */
export function decodeDocumentRef(s: string): DocumentRef | null {
  const parsed = verifyState<DocumentRef>(s, { secret: documentRefSecret() });
  if (!parsed) return null;
  const r = parsed as unknown as Record<string, unknown>;
  const f = r.fetch as Record<string, unknown> | undefined;
  if (typeof r.kind !== 'string' || typeof r.bindingId !== 'string' || !f) return null;
  if (typeof f.action !== 'string' || typeof f.method !== 'string' || typeof f.params !== 'object' || f.params === null) return null;
  // Read-verb-only floor: the SDK byte-fetch the route re-dispatches must be a
  // pure read (files.get/alt=media, attachments.get, …). A signed-but-write ref
  // is still rejected — defense in depth against a mint-site bug.
  if (!isPassthroughReadVerb(f.method as string)) return null;
  return { kind: r.kind as ConnectorKind, bindingId: r.bindingId, fetch: { action: f.action as string, method: f.method as string, params: f.params as Record<string, unknown> } };
}

/** The byte-route url the agent's download tool fetches. Relative — the agent-side
 *  tool prepends WORKSPACES_API_URL. Mirrors the mock route shape, under :kind. */
export function connectorDocumentUrl(workspaceId: string, kind: ConnectorKind, ref: string): string {
  return `/v1/workspaces/${workspaceId}/connectors/${kind}/document/${ref}`;
}

/** Build the deliver-contract payload a real doc action returns. */
export function buildDeliverPayload(args: {
  workspaceId: string;
  kind: ConnectorKind;
  bindingId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  fetch: DocumentFetchSpec;
}): ConnectorDocumentPayload {
  const ref = encodeDocumentRef({ kind: args.kind, bindingId: args.bindingId, fetch: args.fetch });
  return {
    documentId: ref,
    filename: args.filename,
    mimeType: args.mimeType,
    sizeBytes: args.sizeBytes,
    url: connectorDocumentUrl(args.workspaceId, args.kind, ref),
  };
}

/** Normalize whatever an SDK byte-fetch returns (Buffer / ArrayBuffer / base64 string /
 *  {data}) into a Buffer for streaming. Connectors' alt=media / attachment.get return
 *  varied shapes; this funnels them. */
export function bytesFromSdkResult(data: unknown): Buffer | null {
  if (data == null) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === 'string') {
    // base64 (gmail attachments are base64url) or base64url
    const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(b64, 'base64');
  }
  if (typeof data === 'object') {
    const o = data as Record<string, unknown>;
    // gmail attachments: { data: <base64url>, size }; drive media sometimes { data: <buffer|string> }
    if (typeof o.data === 'string' || Buffer.isBuffer(o.data) || o.data instanceof Uint8Array) {
      return bytesFromSdkResult(o.data);
    }
  }
  return null;
}
