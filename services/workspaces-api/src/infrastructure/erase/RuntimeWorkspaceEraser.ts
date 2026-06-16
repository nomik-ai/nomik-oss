// 🟡 INFRASTRUCTURE LAYER — GDPR runtime plane drop (P1-20).
//
// The workspace-scoped twin of agents-api's per-agent runtime teardown (P1-15). When a workspace is
// permanently erased (right-to-erasure), workspaces-api drops the PG rows, the NATS account/streams,
// the file tree and the tenant Docker network — but the RUNNING agent sandbox containers live in
// runtime-api's Docker, which workspaces-api can't reach directly. This client calls runtime-api's
// workspace-teardown s2s route to terminate them.
//
// MUST run BEFORE the PG drop: runtime-api resolves the live containers from sandbox_sessions WHERE
// workspace_id — once the PG transaction deletes those rows the teardown finds nothing (the same
// before-PG ordering NatsWorkspaceEraser needs). Terminating first also unblocks the network plane:
// a sandbox container still attached to tenant-<id> makes the bridge removal fail with 403.
//
// Mirrors RuntimeHireClient (same S2S signer + peer URL). UNLIKE the agent-delete path (P1-15), a
// teardown failure here does NOT abort the erase — PostgresGdprRepository records it and proceeds,
// because the legal obligation to purge PII outweighs a briefly-orphaned container whose volume +
// network are being wiped anyway. So `erase` THROWS on failure and the caller decides what to do.

import type { Logger } from 'winston';
import { mintServiceToken } from '@nomik/platform';
import appConfig from '@config/environment';

const SERVICE_NAME = 'workspaces-api';

export interface RuntimeWorkspaceEraseResult {
  /** Session ids that were terminated (containers stopped + removed). */
  terminated: string[];
  count: number;
}

export class RuntimeWorkspaceEraser {
  private readonly baseUrl: string;

  constructor(
    private readonly logger?: Logger,
    baseUrl?: string,
  ) {
    this.baseUrl = baseUrl ?? appConfig.peers.runtimeApiUrl;
  }

  async erase(workspaceId: string): Promise<RuntimeWorkspaceEraseResult> {
    const authorization = `Bearer ${mintServiceToken(SERVICE_NAME)}`;
    const url = `${this.baseUrl}/api/sandbox/_s2s/workspaces/${encodeURIComponent(workspaceId)}/sessions`;
    const res = await fetch(url, { method: 'DELETE', headers: { Authorization: authorization } });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`runtime-api _s2s/workspaces/:id/sessions returned ${res.status}: ${body.slice(0, 200)}`);
    }
    // runtime-api wraps the payload in ApiResponse.success → { success, data: { terminated, count }, metadata }.
    const parsed = (await res.json().catch(() => null)) as { data?: Partial<RuntimeWorkspaceEraseResult> } | null;
    const data = parsed?.data ?? {};
    const count = typeof data.count === 'number' ? data.count : 0;
    const terminated = Array.isArray(data.terminated) ? data.terminated : [];
    this.logger?.info('Workspace runtime torn down before erase', { workspaceId, terminated: count });
    return { terminated, count };
  }
}
