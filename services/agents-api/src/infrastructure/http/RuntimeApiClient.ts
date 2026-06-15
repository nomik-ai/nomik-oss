// 🟡 INFRASTRUCTURE LAYER — control-plane → runtime provisioning client.
//
// agents-api calls runtime-api server-to-server when starting/stopping/creating
// an agent's sandbox. WS11 §2.3: this call now carries a SERVICE-AUDIENCE JWT
// (`aud=agentworkspace-services`, `sub=agents-api`) — NOT a forwarded user
// JWT. The two token classes are deliberately separate so a leaked s2s key
// can't impersonate humans and a leaked user token can't be replayed against
// service-only endpoints.
//
// Previously we forwarded the human's bearer so runtime-api could scope the
// session to that user. With the s2s switch:
//   - The Authorization header is the service token (minted fresh per call,
//     5m TTL — single-request lifetime). No user secret crosses the network.
//   - The originating human's identity (who clicked Start) rides in the
//     request body's `requestedBy` field. runtime-api uses it as the session's
//     operator principal for audit + ALS-scoped messaging.
//   - The receiving runtime-api route is `/api/sandbox/_s2s/sessions` (and
//     `…/_s2s/sessions/:id`), guarded by `requireServiceAuth('agents-api')`.
//     The existing `/api/sandbox/sessions` path stays user-JWT-only.
//
// Node 20 global fetch — no new dependency.

import { createS2sFetch } from '@nomik/platform';
import appConfig from '@config/environment';

const RUNTIME_API_URL = appConfig.peers.runtimeApiUrl;
// Container creation can be slow (image pull / boot); keep this generous but bounded.
const TIMEOUT_MS = 30000;
// Read paths (e.g. runtime-snapshot for the UI chip) hit cheap in-memory + PG
// state and serve a UI poll — a 30s block on a degraded runtime-api would
// freeze the chip render. Aggressive ceiling keeps the UI responsive.
const READ_TIMEOUT_MS = 2000;

const SERVICE_NAME = 'agents-api';

// P3.1 — closes the P1.6 deferred migration. The factory's returned fn auto-
// mints the s2s token AND forwards the inbound X-Request-Id from the request-
// log AsyncLocalStorage. Cross-service trace stitching becomes automatic
// instead of every caller plumbing requestId manually.
const s2sFetch = createS2sFetch({ callerService: SERVICE_NAME });

// A transport-level failure (ECONNREFUSED, DNS, socket reset, timeout abort)
// makes `s2sFetch` REJECT instead of resolving a non-OK Response — so it never
// hits the `!res.ok` branches below that wrap failures as RuntimeProvisioningError.
// Left unwrapped, the bare reject bubbles to AgentController.handleTransitionError
// and falls through to the 409 INVALID_TRANSITION catch-all — which falsely
// implies an agent state-machine problem on a retryable network fault (and made
// the training harness treat a runtime-api blip as fatal). Routing every s2s call
// through this wrapper surfaces transport faults as 502 RUNTIME_UNAVAILABLE.
// INC-2026-06-11-s2s-loopback-ipv6-breaks-runtime-api-start.
async function s2sOrThrow(url: string, init: RequestInit): Promise<Response> {
  try {
    return await s2sFetch(url, init);
  } catch (err) {
    const cause = (err as { cause?: { code?: string } })?.cause?.code;
    const detail = cause ?? (err instanceof Error ? err.message : String(err));
    throw new RuntimeProvisioningError(`runtime-api unreachable: ${detail}`);
  }
}

export interface RequestedBy {
  /** The control-plane user id (the human who triggered start/stop in the UI). */
  userId: string;
  /** Display name for audit + chat. */
  displayName: string;
  /** Optional email — kept out of the wire body when absent. */
  email?: string;
}

export interface ProvisionedSession {
  readonly sessionId: string;
  readonly containerId: string | null;
}

/** Mirror of runtime-api's AgentRuntimeInfo — kept locally to avoid a cross-service type import. */
export interface ImageIdentity {
  semver: string;
  gitSha: string;
  builtAt: string;
  digest: string;
  ref: string;
}
export interface RuntimeSnapshot {
  containerId?: string;
  containerStatus?: string;
  ipAddress?: string;
  ports?: number[];
  image?: ImageIdentity;
  latestImage?: ImageIdentity;
  isLatest?: boolean;
}

export class RuntimeApiClient {
  async createSession(params: {
    agentId: string;
    workspaceId?: string;
    /** The human whose intent this provisioning serves. Passed through to
     *  runtime-api as the session's operator principal. Required for the
     *  s2s path — runtime-api uses this to populate audit + the messaging
     *  Gateway's recordHuman, the same shape the user-JWT path produced
     *  from `req.user`. */
    requestedBy: RequestedBy;
    /** ORACLE-UNIFICATION (2026-06-03 — §5 P3+P4) — canonical 'oracle' makes runtime-api bypass
     *  the per-workspace LLM-connector gate (fleet_status) and read NOMIK_ORACLE_ANTHROPIC_KEY
     *  from platform env so the Oracle runs on the Nomik-subsidized tier. 'specialist' (default)
     *  enforces fleet_status='active' (≥1 active LLM connector_binding for the workspace). */
    kind?: 'oracle' | 'specialist';
    /** Optional carry-through fields the user-facing route accepts. */
    sandboxId?: string;
    cliType?: string;
    persona?: unknown;
    model?: string;
    engine?: string;
    /** next-UX P4 frame 22 (A3) — the external agent's brain endpoint, resolved from the binding by
     *  agents-api (StartAgentUseCase). Only set for engine='external'; runtime-api injects it as
     *  EXTERNAL_AGENT_URL into the sandbox env. */
    externalAgentEndpoint?: string;
    configuration?: unknown;
    name?: string;
  }): Promise<ProvisionedSession> {
    const res = await s2sOrThrow(`${RUNTIME_API_URL}/api/sandbox/_s2s/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        autonomous: true,
        requestedBy: params.requestedBy,
        kind: params.kind,
        sandboxId: params.sandboxId,
        cliType: params.cliType,
        persona: params.persona,
        model: params.model,
        engine: params.engine,
        externalAgentEndpoint: params.externalAgentEndpoint,
        configuration: params.configuration,
        name: params.name,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || !body?.success || !body?.data?.sessionId) {
      const reason = body?.error?.message || body?.detail || `HTTP ${res.status}`;
      throw new RuntimeProvisioningError(`runtime-api session create failed: ${reason}`);
    }
    return { sessionId: body.data.sessionId, containerId: body.data.containerId ?? null };
  }

  /** AGENT-RUNTIME-IMAGE-VERSIONING.md §9.2 — read-only runtime snapshot for the
   *  console-web AgentDetail chip (image identity + drift flag + container status).
   *  Returns null on 404/503 so callers degrade cleanly: an offline agent renders
   *  no chip, never an error. */
  async getRuntimeSnapshot(agentId: string): Promise<RuntimeSnapshot | null> {
    const res = await s2sOrThrow(
      `${RUNTIME_API_URL}/api/sandbox/_s2s/agents/${encodeURIComponent(agentId)}/runtime-snapshot`,
      {
        method: 'GET',
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      }
    );
    if (res.status === 404 || res.status === 503) return null;
    if (!res.ok) {
      const body: any = await res.json().catch(() => ({}));
      const reason = body?.error?.message || `HTTP ${res.status}`;
      throw new RuntimeProvisioningError(`runtime-api runtime-snapshot failed: ${reason}`);
    }
    const body: any = await res.json().catch(() => ({}));
    return (body?.data?.runtime ?? null) as RuntimeSnapshot | null;
  }

  /** Terminate EVERY active sandbox session for an agent, regardless of whether the agent row's
   *  `runtime_session_id` was linked (the `agentctl` direct-create path doesn't populate it).
   *  Idempotent — empty list returns `{ terminated: [] }`. Returns the list of terminated session ids. */
  async terminateAllSessionsForAgent(agentId: string): Promise<{ terminated: string[]; count: number }> {
    const res = await s2sOrThrow(
      `${RUNTIME_API_URL}/api/sandbox/_s2s/agents/${encodeURIComponent(agentId)}/sessions`,
      {
        method: 'DELETE',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    );
    if (!res.ok && res.status !== 404) {
      const body: any = await res.json().catch(() => ({}));
      const reason = body?.error?.message || `HTTP ${res.status}`;
      throw new RuntimeProvisioningError(`runtime-api terminate-all failed for agent ${agentId}: ${reason}`);
    }
    if (res.status === 404) return { terminated: [], count: 0 };
    const body: any = await res.json().catch(() => ({}));
    const data = body?.data ?? {};
    return { terminated: Array.isArray(data.terminated) ? data.terminated : [], count: Number(data.count ?? 0) };
  }
}

export class RuntimeProvisioningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeProvisioningError';
  }
}
