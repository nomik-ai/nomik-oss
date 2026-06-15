// Shared host-call for the in-process web tools. Mirrors the connector-action dispatch contract
// (mcp-agent-server/connectors-registry.js): POST to workspaces-api with the CURRENT agent token
// (renewed in place — must read via getAgentToken(), not a load-time constant), RFC-9457 error
// decoding. Web tools are workspace-scoped (Nomik's SearXNG), so NO X-Waker-Assertion.
// See docs/specs/AGNOSTIC-WEB-TOOLS-SPEC.md §5.2.
import type { ToolCtx, ToolResult } from './types';
import { errorResult } from './types';
import { getAgentToken } from '../../../shared/agentToken';

const WORKSPACES_API_URL = process.env.WORKSPACES_API_URL || 'http://localhost:3103';
const REQUEST_TIMEOUT_MS = 45_000;

// Lightweight per-thread loop guard (WEB_MAX_USES_PER_TURN) — bounds runaway search/fetch loops.
// Sliding 60s window per thread; best-effort, in-process. 0/unset → disabled.
const MAX_USES = Number(process.env.WEB_MAX_USES_PER_TURN || 0);
const useWindow = new Map<string, { count: number; at: number }>();
function overCap(threadId: string): boolean {
  if (!MAX_USES) return false;
  const now = Date.now();
  const w = useWindow.get(threadId);
  if (!w || now - w.at > 60_000) { useWindow.set(threadId, { count: 1, at: now }); return false; }
  w.count += 1;
  return w.count > MAX_USES;
}

/** Decode a workspaces-api error body into `{code, detail}`. Handles BOTH envelope shapes: module
 *  errors `{ error: { code, message } }` and the auth layer's flat RFC-9457 `{ code, detail }` — so
 *  the agent sees the REAL reason (e.g. blocked_by_robots) instead of a generic http_<status>. */
export function decodeWebError(status: number, body: any): { code: string; detail: string } {
  const e = (body && typeof body === 'object' && body.error && typeof body.error === 'object') ? body.error : (body ?? {});
  return {
    code: (typeof e.code === 'string' && e.code) || `http_${status}`,
    detail: e.message || e.detail || `HTTP ${status}`,
  };
}

// Flat result shape (not a discriminated union) — agent-runtime compiles with `strict: false`, under
// which TS doesn't narrow a negated boolean discriminant. `ok:false` always carries `result`.
export interface WebCallResult { ok: boolean; data?: unknown; result?: ToolResult }

export async function callWeb(
  op: 'search' | 'fetch' | 'research',
  payload: Record<string, unknown>,
  ctx: ToolCtx,
): Promise<WebCallResult> {
  if (overCap(ctx.threadId)) {
    return { ok: false, result: errorResult(`web_${op}: per-turn web limit reached (${MAX_USES}). Work with what you have or ask the user.`) };
  }
  const token = getAgentToken();
  if (!token) return { ok: false, result: errorResult(`web_${op}: no agent API token available`) };
  const url = `${WORKSPACES_API_URL}/v1/workspaces/${ctx.workspaceId}/web/${op}`;

  const ac = new AbortController();
  const onAbort = (): void => ac.abort();
  ctx.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    let body: any = null;
    try { body = await res.json(); } catch { body = null; }
    if (res.status < 200 || res.status >= 300) {
      const { code, detail } = decodeWebError(res.status, body);
      return { ok: false, result: errorResult(`[${code}] web_${op} failed: ${detail}`) };
    }
    // workspaces-api wraps payloads as { data: ... } (ApiResponse.success) — unwrap.
    return { ok: true, data: body?.data ?? body };
  } catch (err) {
    if (ctx.signal?.aborted) return { ok: false, result: errorResult(`web_${op}: cancelled`) };
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, result: errorResult(`web_${op}: request failed: ${msg}`) };
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
  }
}
