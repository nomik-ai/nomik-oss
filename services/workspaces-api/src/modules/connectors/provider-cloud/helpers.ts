// 🟣 PROVIDER-CLOUD — shared simulator helpers (auth, body parsing, tenancy).
//
// Keep per-provider simulators thin: the cross-cutting wire concerns live here so
// a new simulator is just routes + world logic. See docs/specs/MOCK-PROVIDER-CLOUD.md.

import type { SimRequest, SimResponse } from './interceptor';
import { workspaceFromAuth } from './state';

/** The workspace this request belongs to (derived from the bearer/secret). */
export function reqWorkspace(req: SimRequest): string {
  return workspaceFromAuth(req.headers['authorization'] ?? req.headers['x-api-key'] ?? '');
}

/** Bearer-token presence check (most providers). */
export function hasBearer(req: SimRequest): boolean {
  return /^Bearer\s+\S+/i.test(req.headers['authorization'] ?? '');
}

export function json(statusCode: number, body: unknown, headers?: Record<string, string>): SimResponse {
  return { statusCode, body, headers };
}

/** Parse a request body into an object — content-type-agnostic, because the two
 *  interception layers deliver bodies differently (undici: raw string; nock:
 *  pre-parsed object re-stringified). Tries JSON when the body looks like JSON,
 *  else form-urlencoded. */
export function parseBody(req: SimRequest): Record<string, unknown> {
  const raw = req.body;
  if (!raw) return {};
  const t = raw.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object') return v as Record<string, unknown>;
    } catch {
      /* fall through to urlencoded */
    }
  }
  try {
    return Object.fromEntries(new URLSearchParams(raw));
  } catch {
    return {};
  }
}

/** Slack-style RPC dispatch: the method is the last path segment (e.g.
 *  /api/conversations.list → "conversations.list"). */
export function rpcMethod(path: string): string {
  const seg = path.replace(/\/+$/, '').split('/').pop() ?? '';
  return seg;
}
