// 🟡 INFRASTRUCTURE — CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-7.
//
// workspaces-api → runtime-api: mint the X-Waker-Assertion for the approval-resolution wake.
// runtime-api alone holds the SERVICE_S2S_* signing key, so when ApprovalNotifier wakes the
// requester agent on a resolved approval, it POSTs here (service-authed, sub=workspaces-api) to mint
// the assertion that lets the resumed agent use the RESOLVING human's PERSONAL connector for the turn.
//
// Resilience: the assertion is a CAPABILITY, never a precondition — a missing one only fails CLOSED
// to workspace-scope connectors. So every failure path returns null (the notifier omits the
// assertion); a NATS/HTTP hiccup must never break the approval-resolution wake. Mirrors
// RuntimeVoiceChannelClient (the voice-channel S2S caller).

import type { Logger } from 'winston';
import { mintServiceToken } from '@nomik/platform';
import appConfig from '@config/environment';

const SERVICE_NAME = 'workspaces-api';

export interface MintWakerAssertionInput {
  actingPrincipalId: string; // the resolving human (record.approverId) — a canonical identity.principals.id
  agentId: string; // the requester agent woken by the resolution (record.requesterId)
  workspaceId: string;
}

export class RuntimeWakerAssertionClient {
  private readonly baseUrl: string;

  constructor(
    private readonly logger?: Logger,
    baseUrl?: string,
  ) {
    this.baseUrl = baseUrl ?? appConfig.peers.runtimeApiUrl;
  }

  /** Mint the assertion, or null on ANY failure (caller omits it → fail-closed to workspace scope). */
  async mintAssertion(input: MintWakerAssertionInput): Promise<string | null> {
    let authorization: string;
    try {
      authorization = `Bearer ${mintServiceToken(SERVICE_NAME)}`;
    } catch (err) {
      this.logger?.warn?.('waker-assertion: s2s token mint failed; omitting (fail-closed)', { error: (err as Error)?.message });
      return null;
    }
    try {
      const res = await fetch(`${this.baseUrl}/api/sandbox/_s2s/waker-assertion/mint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        // 422 unmintable is the expected fail-closed signal (unresolvable agent / no key) — not an error.
        this.logger?.debug?.('waker-assertion: runtime-api declined; omitting (fail-closed)', {
          status: res.status,
          workspaceId: input.workspaceId,
        });
        return null;
      }
      const body = (await res.json().catch(() => null)) as { assertion?: string } | null;
      return typeof body?.assertion === 'string' && body.assertion ? body.assertion : null;
    } catch (err) {
      this.logger?.warn?.('waker-assertion: runtime-api unreachable; omitting (fail-closed)', { error: (err as Error)?.message });
      return null;
    }
  }
}
