// 🟢 APPLICATION LAYER - Start Agent Use Case (WS1 Phase 3)
// "Start" provisions a REAL runtime session (a Docker container) via runtime-api and records the
// session/container ids on the agent row — so the control plane reflects the running fleet, not just
// a status string. WS11 §2.3: the call to runtime-api uses a SERVICE token (sub=agents-api);
// `requestedBy` carries the originating human's identity for audit + ALS-scoped messaging.

import { AgentRepository } from '@domain/repositories/AgentRepository';
import { Agent, AgentId, UserId } from '@domain/entities/Agent';
import { RuntimeApiClient, RequestedBy } from '@infrastructure/http/RuntimeApiClient';
import { AgentNotFoundError } from './AgentErrors';
import type { Logger } from 'winston';

export interface StartAgentRequest {
  readonly agentId: AgentId;
  readonly ownerId: UserId;
  readonly requestedBy: RequestedBy;
  readonly workspaceId?: string;
}

export class StartAgentUseCase {
  constructor(
    private readonly agentRepository: AgentRepository,
    private readonly runtimeApi: RuntimeApiClient,
    private readonly logger: Logger
  ) {}

  async execute(req: StartAgentRequest): Promise<Agent> {
    // RLS scopes findById to the active workspace + the API gate authorizes the caller
    // is a member of that workspace — a cross-tenant agent id returns null = NotFound.
    const agent = await this.agentRepository.findById(req.agentId);
    if (!agent) throw new AgentNotFoundError(req.agentId);

    // R2-F6 idempotency. Pre-fix, two consecutive Start calls on the same
    // agent each provisioned a fresh runtime session: the second
    // `runtimeApi.createSession` overwrote `runtime_session_id` and orphaned
    // the first container (host-side; the runtime-api had no link back to
    // reap it). Now: if the agent already carries a session id, return the
    // current row — the controller surfaces the same 200 + agent.toPublicData
    // payload the first start did, but no second container is born.
    if (agent.runtimeSessionId) {
      this.logger.info('Start short-circuited — agent already has a runtime session', {
        agentId: agent.id, sessionId: agent.runtimeSessionId,
      });
      return agent;
    }

    // Validate the transition cheaply (throws if in 'error' state) BEFORE the expensive runtime call.
    agent.start();

    // Provision the real session. A RuntimeProvisioningError bubbles up and we never persist, so the
    // agent's stored status is left untouched on failure.
    // ORACLE-UNIFICATION (2026-06-03 — §5 P3+P4): pass the canonical `kind` directly. Oracle
    // (kind='oracle') sessions bypass the fleet_status (per-workspace LLM connector) gate and read
    // NOMIK_ORACLE_ANTHROPIC_KEY from platform env — every workspace gets a working Oracle out of
    // the box without needing the operator to connect a provider first.
    const kind: 'oracle' | 'specialist' = agent.kind === 'oracle' ? 'oracle' : 'specialist';
    // INCIDENT-2026-06-01 (fleet-specialist-model-mislabeled-as-sonnet): the
    // start path threaded NONE of the agent's stored model, so runtime-api's
    // ModelPolicy.resolve() fell through to SONNET_DEFAULT and every fleet
    // specialist ran with AGENT_MODEL=claude-sonnet-4-6 — mislabeling DeepSeek
    // spend as Anthropic Sonnet in cost_event. Pass the agent's configured
    // model/engine/persona so ModelPolicy resolves the real value (e.g.
    // deepseek-v4-flash). Scoped to fleet: Nomik (kind='oracle') resolves
    // NOMIK_ORACLE_* independently at call time and must stay untouched.
    const fleetLlm = kind === 'specialist'
      ? { model: agent.model ?? undefined, engine: agent.engine ?? undefined, persona: agent.persona }
      : {};

    // next-UX P4 frame 22 (A3) — external-brain agents. Resolve the binding's endpoint (workspace-gated
    // + active-only SECDEF, mig 031) and hand it to runtime-api so it injects EXTERNAL_AGENT_URL. FAIL
    // CLOSED: an external agent with no resolvable/active binding cannot start (no silent fallback to an
    // LLM lane). req.workspaceId is required here (the SECDEF gates on it); a missing one → no endpoint.
    let externalAgentEndpoint: string | undefined;
    if (agent.engine === 'external') {
      if (!agent.externalBindingId || !req.workspaceId) {
        throw new Error('Cannot start external agent: missing binding or workspace context');
      }
      const url = await this.agentRepository.resolveExternalEndpoint(agent.externalBindingId, req.workspaceId);
      if (!url) {
        throw new Error('Cannot start external agent: its brain binding is not active or not reachable in this workspace');
      }
      externalAgentEndpoint = url;
    }

    const session = await this.runtimeApi.createSession({
      agentId: agent.id,
      workspaceId: req.workspaceId,
      requestedBy: req.requestedBy,
      kind,
      ...fleetLlm,
      ...(externalAgentEndpoint ? { externalAgentEndpoint } : {}),
    });
    agent.linkRuntimeSession(session.sessionId, session.containerId);
    // Stamp last_execution at the start of a session — the column was
    // eternally NULL because updateLastExecution() had no callers, so the
    // backoffice "Last execution" was always "—". Persisted by the update below.
    agent.updateLastExecution();

    const updated = await this.agentRepository.update(agent);
    this.logger.info('Agent started — runtime session provisioned', {
      agentId: agent.id,
      sessionId: session.sessionId,
      containerId: session.containerId,
    });
    return updated;
  }
}
