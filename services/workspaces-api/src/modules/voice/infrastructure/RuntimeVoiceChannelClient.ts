// 🟡 INFRASTRUCTURE LAYER — WS5: workspaces-api → runtime-api voice-channel provisioning client.
//
// A phone call must become a real `grp.` channel (sidebar entry + live transcript) the instant it
// connects (D-VOICE-34). Channels live in runtime-api (their domain owner), so we POST the new call
// to runtime-api's service-authed /_s2s/voice-channel/channel BEFORE dispatching the voice-worker,
// and use the returned channelId in the dispatch metadata. Auth: WS11 §2.3 s2s JWT (sub=workspaces-api).
//
// Resilience: the channel is a UX layer, NOT a precondition for the call. On any failure we log +
// return null and the caller falls back to the raw call id, so the call still connects (degraded: no
// sidebar/transcript entry). A phone call must never fail because the chat fabric hiccuped.

import type { Logger } from 'winston';
import { mintServiceToken } from '@nomik/platform';
import appConfig from '@config/environment';

const SERVICE_NAME = 'workspaces-api';

export interface EnsureVoiceChannelInput {
  workspaceId: string;
  agentId: string;
  peerE164: string; // the OTHER party's number (inbound caller / outbound callee)
  direction: 'inbound' | 'outbound';
  callKey: string; // the stable SIP call id — the channel id is derived from it (idempotent)
}

export class RuntimeVoiceChannelClient {
  private readonly baseUrl: string;

  constructor(
    private readonly logger: Logger,
    baseUrl?: string,
  ) {
    this.baseUrl = baseUrl ?? appConfig.peers.runtimeApiUrl;
  }

  /** Create-or-get the grp. channel backing this call. Returns the channelId, or null on any
   *  failure (the caller then dispatches with the raw call id — degraded, but the call connects). */
  async ensureChannel(input: EnsureVoiceChannelInput): Promise<string | null> {
    let authorization: string;
    try {
      authorization = `Bearer ${mintServiceToken(SERVICE_NAME)}`;
    } catch (err) {
      this.logger.warn('voice-channel: s2s token mint failed; falling back to raw call id', { error: (err as Error)?.message });
      return null;
    }
    try {
      const res = await fetch(`${this.baseUrl}/api/sandbox/_s2s/voice-channel/channel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        this.logger.warn('voice-channel: runtime-api create failed; falling back to raw call id', {
          status: res.status,
          workspaceId: input.workspaceId,
        });
        return null;
      }
      const body = (await res.json().catch(() => null)) as { channelId?: string } | null;
      return typeof body?.channelId === 'string' ? body.channelId : null;
    } catch (err) {
      this.logger.warn('voice-channel: runtime-api unreachable; falling back to raw call id', { error: (err as Error)?.message });
      return null;
    }
  }
}
