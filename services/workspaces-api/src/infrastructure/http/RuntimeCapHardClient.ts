// 🟡 INFRASTRUCTURE LAYER — workspaces-api → runtime-api: cost-cap hard-enforcement hot-add (P1-31).
//
// runtime-api's CostCapHardSubscriber enumerates workspaces ONCE at boot and subscribes each to its
// per-account cost.cap.hard.<wsId> subject (the signal that pauses a workspace's agents when they
// cross the WS3 hard cost cap). A workspace created AFTER runtime-api last booted had no subscriber,
// so its agents kept spending past the cap until the next restart. CreateWorkspaceUseCase calls this
// post-commit — the cross-service twin of its in-process CostConsumer/EventsBusPool/BoardProjector
// hot-adds — so enforcement is live immediately.
//
// Mirrors RuntimeWorkspaceEraser (same S2S signer + runtime-api peer URL). Best-effort by contract:
// the route is idempotent and runtime-api's boot enumeration is the backstop, so a failure here is
// logged by the caller (via its bounded() wrapper) and reconciled on the next runtime-api restart —
// it must NOT unwind the freshly-created workspace.

import type { Logger } from 'winston';
import { mintServiceToken } from '@nomik/platform';
import appConfig from '@config/environment';

const SERVICE_NAME = 'workspaces-api';

export class RuntimeCapHardClient {
  private readonly baseUrl: string;

  constructor(
    private readonly logger?: Logger,
    baseUrl?: string,
  ) {
    this.baseUrl = baseUrl ?? appConfig.peers.runtimeApiUrl;
  }

  async attach(workspaceId: string): Promise<void> {
    const authorization = `Bearer ${mintServiceToken(SERVICE_NAME)}`;
    const url = `${this.baseUrl}/api/sandbox/_s2s/workspaces/${encodeURIComponent(workspaceId)}/cap-hard-attach`;
    const res = await fetch(url, { method: 'POST', headers: { Authorization: authorization } });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`runtime-api _s2s/workspaces/:id/cap-hard-attach returned ${res.status}: ${body.slice(0, 200)}`);
    }
    this.logger?.info('Runtime cost-cap-hard subscription hot-added', { workspaceId });
  }
}
