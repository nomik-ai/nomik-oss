// 🟡 INFRASTRUCTURE LAYER — workspaces-api template fetch (S2S).
//
// Used by CreateAgentUseCase when the POST /api/agents body carries a
// `templateId`. We don't have the template catalog locally (it lives in
// workspaces-api with the rest of the workspace-scoped data); we fetch the
// template row, then materialise either ONE agent (kind='agent') or N agents
// (kind='squad').
//
// WS11 §2.3 / WS-ISO pattern: mint a service-audience JWT
// (`sub=agents-api`) per request. The receiving route is
// GET /v1/_s2s/templates/:id?workspaceId=<uuid> guarded by
// requireServiceAuth('agents-api'). The workspaceId is REQUIRED — workspace
// scoping happens at the URL/query layer, not via a forwarded user JWT.
//
// Node 20 global fetch — no new dependency.

import { createS2sFetch } from '@nomik/platform';
import appConfig from '@config/environment';

const WORKSPACES_API_URL = appConfig.peers.workspacesApiUrl;
const TIMEOUT_MS = 10000;
const SERVICE_NAME = 'agents-api';

// Module-level factory: the returned fn auto-mints the s2s token + forwards
// the inbound X-Request-Id (from requestLogContext ALS) per call. P1.6
// shipped the helper; P3.1 closes the deferred migration of this caller.
const s2sFetch = createS2sFetch({ callerService: SERVICE_NAME });

export type TemplateKind = 'squad' | 'agent' | 'connector' | 'trigger';

// Mirror of what workspaces-api returns. `spec` is `unknown` here — the
// use case validates / narrows per kind.
export interface TemplateRow {
  id: string;
  workspaceId: string | null;
  kind: TemplateKind;
  slug: string;
  name: string;
  tagline: string | null;
  available: boolean;
  visibility: 'system' | 'workspace' | 'private';
  spec: unknown;
  createdAt: string;
  updatedAt: string;
}

export class TemplateNotFoundError extends Error {
  constructor(id: string) {
    super(`Template ${id} not found`);
    this.name = 'TemplateNotFoundError';
  }
}

export class TemplateFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateFetchError';
  }
}

export class TemplatesApiClient {
  async getById(params: { id: string; workspaceId: string }): Promise<TemplateRow> {
    const url = new URL(`${WORKSPACES_API_URL}/v1/_s2s/templates/${encodeURIComponent(params.id)}`);
    url.searchParams.set('workspaceId', params.workspaceId);

    const res = await s2sFetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.status === 404) {
      throw new TemplateNotFoundError(params.id);
    }
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || !body?.success || !body?.data?.template) {
      const reason = body?.error?.message || body?.detail || `HTTP ${res.status}`;
      throw new TemplateFetchError(`workspaces-api template fetch failed: ${reason}`);
    }
    return body.data.template as TemplateRow;
  }
}
