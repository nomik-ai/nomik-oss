// 🟡 INFRASTRUCTURE LAYER - WS9 PR4: write client for WS3's spend-cap setter.
//
// On plan change (webhook), WS9 mirrors the plan's `includedUsageUsd` to WS3's
// workspace spend cap via PUT /api/usage/caps/workspace. This makes the
// commercial limit and the technical hard-stop ONE configuration — WS9 owns
// commercial intent, WS3 owns enforcement (the spec's "two owners" pattern).
//
// Auth: WS11 §2.3 service-to-service JWT. The Authorization header carries a
// freshly-minted service token (`sub=workspaces-api`, `aud=agentworkspace-
// services`) — NOT a forwarded user JWT. Tokens are short-lived (5m default)
// and minted per call; no long-lived secret is shared with WS3 beyond the s2s
// keypair the platform already holds.
//
// Dev posture mirrors UsageReader: if WS3_API_URL is unset OR the call fails,
// log and continue — the subscription upsert must NEVER block on WS3. The
// reconciliation is best-effort + idempotent; a missed sync will be caught on
// the next plan change OR a periodic reconcile job (future).

import type { Logger } from 'winston';
import { createS2sFetch } from '@nomik/platform';
import appConfig from '@config/environment';

const SERVICE_NAME = 'workspaces-api';

// P3.1 — closes the P1.6 deferred migration. The Ws3 cap setter runs from
// the Stripe webhook handler, so the inbound request_id is auto-forwarded
// via the AsyncLocalStorage that requestLogContext binds at the webhook
// edge. Cross-service trace stitching between the webhook event and the
// WS3 cap mutation becomes automatic.
const s2sFetch = createS2sFetch({ callerService: SERVICE_NAME });

export interface SetWorkspaceCapInput {
  workspaceId: string;
  limitUsd: number | null; // null = clear the cap
  reason?: string; // free-text for the WS3 audit (e.g. "plan: pro")
}

export class Ws3CapClient {
  private readonly baseUrl: string | null;

  constructor(
    private readonly logger: Logger,
    baseUrl?: string,
  ) {
    this.baseUrl = baseUrl ?? appConfig.peers.ws3ApiUrl ?? null;
  }

  isConfigured(): boolean {
    return this.baseUrl !== null;
  }

  // Best-effort cap setter. Returns true on a 2xx, false otherwise; never throws.
  // Caller's commit (subscription upsert) must succeed independently — a failed
  // cap sync is a degradation, not a transaction abort.
  async setWorkspaceCap(input: SetWorkspaceCapInput): Promise<boolean> {
    if (!this.baseUrl) {
      this.logger.info('WS3_API_URL not set; skipping spend cap sync', {
        workspaceId: input.workspaceId,
        limitUsd: input.limitUsd,
      });
      return false;
    }
    try {
      const url = `${this.baseUrl.replace(/\/+$/, '')}/api/usage/caps/workspace`;
      const res = await s2sFetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: input.workspaceId,
          limitUsd: input.limitUsd,
          reason: input.reason,
        }),
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) {
        this.logger.warn('WS3 cap setter returned non-OK', {
          status: res.status,
          workspaceId: input.workspaceId,
        });
        return false;
      }
      this.logger.info('WS3 spend cap synced', {
        workspaceId: input.workspaceId,
        limitUsd: input.limitUsd,
      });
      return true;
    } catch (err: any) {
      this.logger.warn('WS3 cap setter unreachable', {
        error: err.message,
        workspaceId: input.workspaceId,
      });
      return false;
    }
  }
}
