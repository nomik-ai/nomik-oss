import type { Gate, GateDecision, GateInput } from './types.js';

// The gate decides over broker-DERIVED evidence (the real DOM node), never the
// agent's self-description. Three implementations:
//   - HttpGate       — production: POST the evidence to workspaces-api's evaluateGate
//                      (which applies the mandate cap + any human approval) (PR4).
//   - AutoApproveGate — dev/test only: approves every action. LOUDLY logged.
//   - DenyGate        — test only: denies everything (proves the deny path).

export class AutoApproveGate implements Gate {
  readonly seen: GateInput[] = [];
  async decide(input: GateInput): Promise<GateDecision> {
    this.seen.push(input);
    return { decision: 'approve', reason: 'auto-approve (dev/test gate)' };
  }
}

export class DenyGate implements Gate {
  async decide(): Promise<GateDecision> {
    return { decision: 'deny', reason: 'deny-all (test gate)' };
  }
}

/** Production gate: delegate the decision to workspaces-api over HTTP. The unit only
 *  ever sees a Bearer token scoped to this session; the broker never sees the secret
 *  vault. A non-2xx or malformed response is a hard DENY (fail-closed). */
export class HttpGate implements Gate {
  constructor(
    private readonly url: string,
    private readonly authToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async decide(input: GateInput): Promise<GateDecision> {
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.authToken}`,
        },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        return { decision: 'deny', reason: `gate-http-${res.status}` };
      }
      const body = (await res.json()) as Partial<GateDecision>;
      if (body.decision !== 'approve') {
        return { decision: 'deny', reason: body.reason ?? 'gate-denied' };
      }
      return { decision: 'approve', reason: body.reason ?? 'gate-approved' };
    } catch (err) {
      return { decision: 'deny', reason: `gate-unreachable: ${String((err as Error)?.message ?? err)}` };
    }
  }
}
