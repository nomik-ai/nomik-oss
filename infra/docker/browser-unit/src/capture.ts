import type { CaptureRequest, CaptureResult, CaptureSink } from './types.js';

// BROWSER-CONTROL T1.1 — the out-of-band capture channel.
//
// When the broker captures a minted credential (under gate approval), it must persist it
// WITHOUT the secret ever passing back through the agent/model. HttpCaptureSink POSTs the
// secret directly to runtime-api's /internal/browser-capture (the same host the gate lives
// on, reachable over the tenant network), authed by the per-session gate token. runtime-api
// forwards it to workspaces-api's vault over s2s. The agent only ever receives the coarse
// CaptureResult (ok + bindingId, or a reason) — never the secret, never the provider error.
//
// This intentionally mirrors HttpGate (gate.ts): the unit only ever holds a session-scoped
// Bearer token; it never sees the vault. A non-2xx or malformed response is a hard failure.

export class HttpCaptureSink implements CaptureSink {
  constructor(
    private readonly url: string,
    private readonly authToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(req: CaptureRequest): Promise<CaptureResult> {
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.authToken}`,
        },
        // Only the selector travels as evidence — NEVER the field's value/html.
        body: JSON.stringify({
          kind: req.kind,
          authMode: req.authMode,
          secret: req.secret,
          evidence: { selector: req.evidence.selector },
        }),
      });
      if (!res.ok) return { ok: false, reason: `capture-http-${res.status}` };
      const body = (await res.json()) as Partial<CaptureResult>;
      if (!body.ok) return { ok: false, reason: body.reason ?? 'capture-rejected' };
      return { ok: true, bindingId: body.bindingId };
    } catch (err) {
      return { ok: false, reason: `capture-unreachable: ${String((err as Error)?.message ?? err)}` };
    }
  }
}
