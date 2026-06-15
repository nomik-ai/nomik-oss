// 🟡 INFRASTRUCTURE — workspaces-api → runtime-api: synchronous hire provisioning.
//
// workspaces-api OWNS the agent.hire approval (PG). On Approve it calls runtime-api's
// `/api/sandbox/_s2s/hire/provision` to create the agent NOW — no NATS hop on the operator's
// click — and gets back the terminal hire state, which it mirrors onto the PG approval so the
// card animates Approve → Hiring → Joined from one source of truth. Mirrors
// RuntimeWakerAssertionClient (same S2S signer + peer URL); unlike that fail-closed mint, a
// provision failure THROWS so the caller can mark the approval failed (the hire didn't happen).

import type { Logger } from 'winston';
import { mintServiceToken } from '@nomik/platform';
import appConfig from '@config/environment';

const SERVICE_NAME = 'workspaces-api';

export interface ProvisionHireInput {
  workspaceId: string;
  approvalId: string;
  decision: 'approve' | 'deny';
  reason?: string;
  approver: { userId: string; displayName: string };
  requesterId: string;
  channelId?: string;
  messageId?: string;
  threadRootId?: string;
  hire: { role: string; expertise: string[] };
}

export interface ProvisionHireResult {
  hireId: string;
  /** HireState value — ACTIVE | BLOCKED_FLEET_DORMANT | FAILED | DENIED | … */
  state: string;
  agentId: string | null;
  runtimeSessionId: string | null;
  errorMessage: string | null;
}

export class RuntimeHireClient {
  private readonly baseUrl: string;

  constructor(
    private readonly logger?: Logger,
    baseUrl?: string,
  ) {
    this.baseUrl = baseUrl ?? appConfig.peers.runtimeApiUrl;
  }

  async provision(input: ProvisionHireInput): Promise<ProvisionHireResult> {
    const authorization = `Bearer ${mintServiceToken(SERVICE_NAME)}`;
    const res = await fetch(`${this.baseUrl}/api/sandbox/_s2s/hire/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`runtime-api _s2s/hire/provision returned ${res.status}: ${body.slice(0, 200)}`);
    }
    const body = (await res.json().catch(() => null)) as ProvisionHireResult | null;
    if (!body || typeof body.state !== 'string' || typeof body.hireId !== 'string') {
      throw new Error('runtime-api hire/provision: malformed response');
    }
    return body;
  }
}
