// 🟢 APPLICATION LAYER - Create Session Use Case (Backend API with Frontend-Terminal Integration)

import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import { SandboxSession, createSessionId, SessionConfiguration, DEFAULT_SESSION_CONFIG } from '../../../domain/entities/SandboxSession';
import { SandboxRepository } from '../../../domain/repositories/SandboxRepository';
import { createSandboxId, Sandbox } from '../../../domain/entities/Sandbox';
import { SandboxSessionRepository } from '../../../domain/repositories/SandboxSessionRepository';
import { ContainerService } from '../../../domain/services/ContainerService';
import { ImageIdentity } from '../../../domain/messaging/AgentProfile';
import { PtyService } from '../../../infrastructure/pty/PtyService';
import { WorkspaceVaultReader } from '../../../infrastructure/vault/WorkspaceVaultReader';
import { OperatorContextPrefsReader } from '../../../infrastructure/contextPrefs/OperatorContextPrefsReader';
import { WorkspaceGateReader } from '../../../infrastructure/vault/WorkspaceGateReader';
import { AgentJwtMinter } from '../../../infrastructure/auth/AgentJwtMinter';
import { AgentsApiRuntimeConfigClient } from '../../../infrastructure/http/AgentsApiRuntimeConfigClient';
import { resolveOracleRuntimeIdentity } from '../../../infrastructure/oracle/resolveOracleRuntimeIdentity';
import { ModelPolicy } from '../../services/ModelPolicy';
import { resolveFleetLlmChannel } from './resolveFleetLlmChannel';
import { CreateSessionRequest, validateCreateSessionRequest } from './CreateSessionRequest';
import { CreateSessionResponse } from './CreateSessionResponse';
import { AGENT_WORKSPACE_RESOLVER } from '../../../config/AgentWorkspaceResolver';
import { appEnv, liveEnv } from '../../../infrastructure/config/environment';
import { assertPublicUrl, SsrfBlockedError } from '../../../infrastructure/http/ssrf';

// Single source of truth for the agent container image. Was hardcoded inline 3×
// (R4 polish, WS-CONTAINER PR2). On-prem deployments override via env.
const AGENT_IMAGE = appEnv.runtimeImage;

// next-UX P4 frame 22 (A3c) — whether a session-create must pass the per-workspace fleet_status
// (≥1 active LLM connector) gate. ONLY a normal (non-external) specialist does: the Oracle runs on
// Nomik-hosted LLM (its own quota gate), and an external-brain agent (engine='external') brings its
// own brain (the binding, already resolved + validated by agents-api) so it must NOT be blocked by a
// workspace with no LLM provider. Exported + pure so the bypass is a tested contract.
export function requiresFleetStatusGate(kind: 'oracle' | 'specialist', engine: string | undefined): boolean {
  return kind === 'specialist' && engine !== 'external';
}

export class CreateSessionUseCase {
  private readonly maxSessionsPerAgent: number = 5;
  private readonly sessionTimeoutMinutes: number = 60;
  private readonly maxConnectionsPerSession: number = 10;

  constructor(
    private readonly sandboxRepository: SandboxRepository,
    private readonly sessionRepository: SandboxSessionRepository,
    private readonly containerService: ContainerService,
    private readonly ptyService: PtyService,
    private readonly baseUrl: string, // For WebSocket URL generation
    // Per-workspace provider-key source (WS-ISO bullet #4). NO host-env fallback —
    // empty means the workspace hasn't seeded the key; the agent fails at API
    // call time, a visible signal not a silent fleet-wide leak.
    private readonly vaultReader: WorkspaceVaultReader,
    // ORACLE-UNIFICATION (§5 P3+P4) + WS-CONNECTORS-LLM — reads the two policy gates:
    // workspace.fleet_status (must be 'active' for specialist sessions) and the
    // workspace.oracle_quota.status (must be != 'hard_capped' for oracle sessions). Optional only
    // for legacy test paths that don't exercise the gate; production paths pass it.
    private readonly gateReader: WorkspaceGateReader | undefined,
    // WS6 Phase 2 — mints a short-lived AGENT_API_TOKEN per session for the
    // in-container MCP servers (mcp-mem0-server, mcp-agent-server) to call
    // workspaces-api /v1/workspaces/:id/knowledge/* authenticated AS the agent.
    // Optional for test paths that don't exercise the knowledge surface.
    private readonly agentJwtMinter: AgentJwtMinter | undefined,
    // Platform structured logger. All console.* in this file were migrated
    // to this.logger.* per OBSERVABILITY §6 P0.5 / L4.
    private readonly logger: Logger,
    // WS6 Phase 2 — SANDBOX-reachable URL the in-container MCP servers post to.
    // REQUIRED — the DI container injects appConfig.sandbox.workspacesApiUrl
    // (reach-the-host in dev, service URL in deployed). No default on purpose:
    // a hidden fallback is a second config path.
    private readonly workspacesApiUrl: string,
    // SANDBOX-reachable runtime-api URL for in-container runtime actions (e.g.
    // the persona_update `provider` switch → POST /api/sandbox/agents/:id/recreate).
    // REQUIRED — the DI container injects appConfig.sandbox.runtimeApiUrl.
    private readonly runtimeApiUrl: string,
    // Idempotent UPDATE of agent.agents.{engine,model} when kind is
    // 'oracle' — the row otherwise carries the seed-time placeholder while
    // the worker runs whatever NOMIK_ORACLE_* resolves to. Optional for test
    // paths; production wiring lives in DIContainer.
    private readonly agentsApiRuntimeConfigClient: AgentsApiRuntimeConfigClient | undefined = undefined,
    // D45 (DEEP-AUDIT-2026-06-15 §2.2) — reads the operator's context-prefs from
    // workspace.workspace_members so they're injected as OPERATOR_CONTEXT_PREFS_JSON at
    // session-create. Optional: absent (legacy/test paths) → no prefs env → byte-identical prompt.
    private readonly operatorPrefsReader: OperatorContextPrefsReader | undefined = undefined,
  ) {}

  async execute(request: CreateSessionRequest): Promise<CreateSessionResponse> {
    try {
      // 1. Validate request (skip sandboxId validation as it's optional now)
      // validateCreateSessionRequest(request); // Will handle after sandbox generation

      // 2. Generate sandbox ID if not provided
      let sandboxId = request.sandboxId;
      if (!sandboxId) {
        // Auto-generate sandbox ID for new AI runtime sandbox
        sandboxId = uuidv4();
        this.logger.info('sandbox.id.generated', { sandboxId });
      }

      // 2.5. Now validate the complete request with generated sandboxId
      const validationRequest = { ...request, sandboxId };
      validateCreateSessionRequest(validationRequest);

      // WS1 Phase 2.2 — record the agent's workspace BEFORE the container is created so the bind mount
      // (and the file API / watcher / NATS) all resolve the same scoped path. No-op for unscoped calls.
      if (request.workspaceId) {
        AGENT_WORKSPACE_RESOLVER.set(request.agentId, request.workspaceId);
      }

      // 3. Check session limits
      const limitCheck = await this.checkSessionLimits(request.agentId);
      if (!limitCheck.success) {
        return limitCheck.response!;
      }

      // 3.5. ORACLE-UNIFICATION (2026-06-03 — §5 P3+P4): canonical `kind` end-to-end. Policy gate
      // per D51 (reshaped) + D60. Specialist (kind='specialist') sessions require
      // workspace.fleet_status='active' (≥1 active LLM connector_binding); Oracle (kind='oracle')
      // sessions require oracle_quota.status != 'hard_capped'. Skipped when the optional
      // gateReader isn't wired (test paths). Production wiring lives in DIContainer.
      const kind: 'oracle' | 'specialist' = request.kind === 'oracle' ? 'oracle' : 'specialist';
      // next-UX P4 frame 22 (A3c) — an external-brain agent (engine='external') is a specialist but its
      // "LLM connector" is the external binding (already resolved + validated by agents-api), NOT a
      // workspace LLM connector. So it SKIPS the fleet_status gate (requiresFleetStatusGate) — else a
      // workspace with no LLM provider could never run an external agent (whose point is it brings a brain).
      if (this.gateReader && request.workspaceId) {
        if (requiresFleetStatusGate(kind, request.engine)) {
          const fleetStatus = await this.gateReader.getFleetStatus(request.workspaceId);
          if (fleetStatus !== 'active') {
            return CreateSessionResponse.fleetDormant(request.workspaceId);
          }
        } else if (kind === 'oracle') {
          const quotaStatus = await this.gateReader.getOracleQuotaStatus(request.workspaceId);
          if (quotaStatus === 'hard_capped') {
            return CreateSessionResponse.oracleQuotaExhausted(request.workspaceId, quotaStatus);
          }
        }
      }

      // 3.6. next-UX P4 frame 22 — SSRF re-check for an external-brain agent. The endpoint was
      // SSRF-validated at BIND, but the sandbox network is Internal:false (outbound NAT) so a hostname
      // can DNS-rebind to a private/metadata address between bind and provision. Re-validate the
      // resolved endpoint HERE, before EXTERNAL_AGENT_URL is injected — fail closed, never provision a
      // session whose brain endpoint would let the in-sandbox engine reach an internal target.
      if (request.engine === 'external' && request.externalAgentEndpoint) {
        try {
          await assertPublicUrl(request.externalAgentEndpoint);
        } catch (err) {
          const reason = err instanceof SsrfBlockedError ? err.message : 'endpoint validation failed';
          this.logger.warn('external-agent endpoint blocked at provision (SSRF re-check)', { agentId: request.agentId, reason });
          return CreateSessionResponse.externalEndpointBlocked(reason);
        }
      }

      // 4. CLI type: explicit > default. Previously fell back to a shell-path-sniffing
      // helper (detectCliTypeFromShell, removed in WS-CONTAINER PR2) which keyed off
      // `/usr/local/bin/gemini` / `gpt4` paths that don't exist in the image (F4).
      const detectedCliType = request.cliType || 'claude-code';

      // 4.5. Build session configuration (this will normalize the shell)
      const sessionConfiguration = this.buildSessionConfiguration(request);

      // 5. Check if sandbox exists and is running (will auto-create if needed)
      const sandboxResult = await this.validateSandbox(sandboxId, request.agentId, detectedCliType, !!request.autonomous, request.persona, request.model, request.engine, request.workspaceId, request.userId, request.userName, kind, request.workerActivation, request.externalAgentEndpoint);
      if (!sandboxResult.success) {
        return sandboxResult.response!;
      }

      // 5.5. Oracle runtime-identity reconciliation. The seed row carries
      // ('claude','claude-sonnet-4-6') regardless of which provider the Oracle (Oracle persona)
      // actually runs on (OracleSeeder.ts). The in-sandbox oraclePrep resolver reads
      // NOMIK_ORACLE_* and may pick deepseek-v4-flash, etc. We mirror the resolution here and
      // idempotently UPDATE the row so the backoffice agent list reflects truth. Fire-and-forget
      // — a failed reconcile only means the UI keeps the stale string until the next Oracle
      // spawn; never block sandbox boot on it.
      if (kind === 'oracle' && this.agentsApiRuntimeConfigClient && request.workspaceId) {
        const identity = resolveOracleRuntimeIdentity();
        void this.agentsApiRuntimeConfigClient
          .reconcile({
            agentId: request.agentId,
            workspaceId: request.workspaceId,
            engine: identity.engine,
            model: identity.model,
          })
          .then((r) => {
            if (r.changed) {
              this.logger.info('oracle.runtime_identity.reconciled', {
                agentId: request.agentId,
                workspaceId: request.workspaceId,
                engine: identity.engine,
                model: identity.model,
              });
            }
          })
          .catch((err: Error) => {
            this.logger.warn('oracle.runtime_identity.reconcile_failed', {
              agentId: request.agentId,
              workspaceId: request.workspaceId,
              engine: identity.engine,
              model: identity.model,
              err: err.message,
            });
          });
      }

      // 6. Create session entity
      const sessionId = createSessionId(uuidv4());
      const session = SandboxSession.create(
        sessionId,
        sandboxId, // Use the generated or provided sandboxId
        request.agentId,
        sessionConfiguration,
        request.userId,
        request.workspaceId
      );

      // 7. Use the container from the validated/created sandbox with CLI type
      const containerStartResult = await this.startSessionContainer(session, sandboxResult.containerId!, detectedCliType);
      if (!containerStartResult.success) {
        return containerStartResult.response!;
      }

      // 8. Terminal (PTY) attach is the HUMAN-SIDE lane only — `docker exec
      //    -it … bash` so workspace-web's xterm can stream the shell into
      //    the operator's browser. The agent worker boots from the
      //    container's Docker ENTRYPOINT and talks to NATS directly; it
      //    NEVER reads from a PTY. TerminalWebSocketService.ts:145-169
      //    already lazy-creates the PTY on the first WebSocket connect
      //    (`getPty(sessionId) ?? createPty(...)`), so the eager attach
      //    here was redundant for autonomous sessions AND fatal — a host-
      //    side spawn failure (node-pty native ABI mismatch with the
      //    running Node, posix_spawnp on Darwin) would orphan the sandbox
      //    we just created.
      //
      //    Skip the eager attach for autonomous; the human-launched path
      //    keeps it so the terminal is ready the moment the UI opens it.
      //    Either way the WebSocket route attaches on demand because
      //    PtyService is keyed on sessionId.
      let ptyId: string | undefined;
      if (request.autonomous) {
        this.logger.info('session.autonomous.created', {
          sessionId: session.id.value,
          ptyAttach: 'deferred',
        });
      } else {
        const terminalResult = await this.createTerminalSession(session, containerStartResult.containerId!);
        if (!terminalResult.success) {
          return terminalResult.response!;
        }
        ptyId = terminalResult.ptyId;
      }

      // 9. Start session with container; PTY id is undefined for autonomous
      //    (lazy on first WS connect) and set for human-launched (eager).
      session.startSession(containerStartResult.containerId!, ptyId);
      session.markActive();

      // 10. Persist session
      await this.sessionRepository.save(session);

      return CreateSessionResponse.success({
        sessionId: session.id.value,
        agentId: session.agentId,
        sandboxId: session.sandboxId, // Return the actual sandbox ID (generated or provided)
        status: session.status,
        containerId: session.containerId!,
        ptyId: session.ptyId,
        configuration: session.configuration,
        createdAt: session.createdAt.toISOString(),
        websocketUrl: `${this.baseUrl}/api/sandbox/sessions/${session.id.value}/terminal`,
        connectionInfo: {
          maxConnections: this.maxConnectionsPerSession,
          currentConnections: session.connectionCount,
          timeoutMinutes: this.sessionTimeoutMinutes
        },
        message: `Session created successfully with ${detectedCliType} CLI - ready for workspace-web connection`
      });

    } catch (error) {
      return CreateSessionResponse.internalError(
        `Failed to create session: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  /**
   * Capture the runtime image identity for a freshly-created container
   * (AGENT-RUNTIME-IMAGE-VERSIONING.md §6.1). Reads OCI labels off the
   * host-side image record — no container exec — so the identity is known
   * before the worker boots. `inspectContainerImage` already returns null
   * on any docker-side failure (returning null + logging in the adapter);
   * we trust that contract and just no-op on null.
   */
  private async captureImageIdentity(sandbox: Sandbox, containerId: string, imageRef: string): Promise<void> {
    const info = await this.containerService.inspectContainerImage(containerId);
    if (!info) return;
    const identity: ImageIdentity = {
      semver: info.labels['org.opencontainers.image.version'] || '0.0.0',
      gitSha: info.labels['org.opencontainers.image.revision'] || 'unknown',
      builtAt: info.labels['org.opencontainers.image.created'] || '1970-01-01T00:00:00Z',
      digest: info.digest,
      ref: imageRef,
    };
    sandbox.markImageIdentity(identity);
  }

  /** Container env construction for all three sandbox-validation paths
   *  (new-create, recreate-after-vanished, restart-stopped). Centralising
   *  the env shape here closes two prior gaps:
   *    1. ORACLE-UNIFICATION (§5 P3+P4) — kind='oracle' branches the env so the in-sandbox
   *       oraclePrep resolver reads NOMIK_ORACLE_{ENGINE-or-PROVIDER}_KEY (Nomik's platform-level
   *       key, not the workspace vault) and the cost ledger tags traffic as mode='managed' for
   *       Nomik-paid accounting. The three vault-derived ANTHROPIC/OPENAI/GOOGLE keys are empty
   *       for Oracle sessions (precedence walk skipped). Operator-facing env names
   *       NOMIK_ORACLE_* stay per D-ORC-7.
   *    2. WS-ISO bullet #4 — the recreate-vanished and restart-stopped paths previously LACKED
   *       AGENT_API_TOKEN / WORKSPACES_API_URL / WORKSPACE_ID / OPERATOR_USER_ID / OPERATOR_NAME,
   *       so any sandbox that came back online via those paths booted without proper workspace
   *       scoping or operator identity. Helper applies the same complete shape everywhere.
   *
   *  Returns the env object that DockerContainerService passes through as
   *  the container's Env array. */
  private buildContainerEnvironment(opts: {
    agentId: string;
    // The agent's PRINCIPAL id (identity.principals.id) — distinct from agentId (the
    // METADATA id). In-sandbox tools that self-scope on the server-stamped requesterId
    // (req.principal.id) read this as AGENT_PRINCIPAL_ID. Empty when unresolved.
    agentPrincipalId: string;
    sandboxId: string;
    cliType: string | undefined;
    autonomous: boolean;
    anthropicApiKey: string;
    anthropicBaseURL?: string;
    openaiApiKey: string;
    googleApiKey: string;
    nomikOracleAnthropicKey: string;
    anthropicModel: string;
    modelEnv: string;
    engineEnv: string;
    workspaceId: string;
    operatorUserId: string;
    operatorUserName: string;
    agentApiToken: string;
    kind: 'oracle' | 'specialist';
    workerActivation?: 'gated';
    // 🧭 AUTO MODEL ROUTING — the per-turn routing mode (fleet-wide default 'auto'):
    //   'auto'  → scale model + reasoning effort per turn for the best quality/cost/latency.
    //   'eco'   → cost-minimizing bias (cheapest model + lowest effort that still does the job).
    //   'fixed' → pin to the resolved model exactly (opt-out). See docs/specs/AUTO-MODEL-ROUTING.md.
    modelMode: 'auto' | 'eco' | 'fixed';
    // next-UX P4 frame 22 (A3c) — external-brain endpoint → EXTERNAL_AGENT_URL (the externalEngine's
    // baseURLEnvVar). Only set for engine='external'; the worker has no other way to reach the brain.
    externalAgentUrl?: string;
    // D45 — the operator's context-prefs as a JSON string; omitted when there are no meaningful prefs
    // (the worker boots byte-identically without it). See OperatorContextPrefsReader.
    operatorContextPrefsJson?: string;
  }): Record<string, string> {
    const isOracle = opts.kind === 'oracle';
    // Read fresh per create so a host secret/engine flip reaches the next session
    // without a restart (liveEnv.oracle §oracle-secret-rotation contract).
    const oracle = liveEnv.oracle();
    return {
      AGENT_ID: opts.agentId,
      // PRINCIPAL id (identity.principals.id) — the id workspaces-api stamps onto
      // requesterId. In-sandbox self-scoped approval reads compare against this, not
      // AGENT_ID. Omitted when unresolved so the guard falls back to AGENT_ID safely.
      ...(opts.agentPrincipalId ? { AGENT_PRINCIPAL_ID: opts.agentPrincipalId } : {}),
      SANDBOX_ID: opts.sandboxId,
      SESSION_ID: opts.sandboxId,
      CLI_TYPE: opts.cliType || 'claude-code',
      WORKSPACE_PATH: '/workspace',
      // Mutually-exclusive credential channels: vault-derived keys for specialists,
      // NOMIK_ORACLE_ANTHROPIC_KEY for the oracle. The unused side is an empty string
      // (the engine fails loud on first inference call).
      ANTHROPIC_API_KEY: opts.anthropicApiKey,
      // Anthropic-compat endpoint override — set when the workspace's anthropic
      // binding carries a `baseURL` (e.g. `https://api.deepseek.com/anthropic`).
      // claude.engine.ts:209 picks it up via opts.baseURL || undefined and the SDK
      // routes there instead of api.anthropic.com.
      ...(opts.anthropicBaseURL ? { ANTHROPIC_BASE_URL: opts.anthropicBaseURL } : {}),
      OPENAI_API_KEY: opts.openaiApiKey,
      GOOGLE_API_KEY: opts.googleApiKey,
      NOMIK_ORACLE_ANTHROPIC_KEY: opts.nomikOracleAnthropicKey,
      // Engine + provider switch propagation — forward the whole NOMIK_ORACLE_* surface for
      // Oracle sessions so flipping NOMIK_ORACLE_ENGINE (claude|gemini|openai|codex) or
      // NOMIK_ORACLE_PROVIDER (anthropic|deepseek; for the claude engine) on the host
      // immediately reaches the sandbox's oraclePrep resolver. Gated on kind so specialists
      // never see the platform key (post-2026-05-30 $200-burn lesson). Empty vars skipped.
      ...(isOracle ? {
        NOMIK_ORACLE_ENGINE: oracle.engine,
        NOMIK_ORACLE_PROVIDER: oracle.provider,
        // claude lane (anthropic + deepseek-compat endpoints)
        ...(oracle.anthropicBaseUrl ? { NOMIK_ORACLE_ANTHROPIC_BASE_URL: oracle.anthropicBaseUrl } : {}),
        ...(oracle.anthropicModel ? { NOMIK_ORACLE_ANTHROPIC_MODEL: oracle.anthropicModel } : {}),
        ...(oracle.deepseekKey ? { NOMIK_ORACLE_DEEPSEEK_KEY: oracle.deepseekKey } : {}),
        ...(oracle.deepseekBaseUrl ? { NOMIK_ORACLE_DEEPSEEK_BASE_URL: oracle.deepseekBaseUrl } : {}),
        ...(oracle.deepseekModel ? { NOMIK_ORACLE_DEEPSEEK_MODEL: oracle.deepseekModel } : {}),
        // gemini / openai / codex lanes (each engine reads its own KEY/BASE_URL/MODEL)
        ...(oracle.geminiKey ? { NOMIK_ORACLE_GEMINI_KEY: oracle.geminiKey } : {}),
        ...(oracle.geminiBaseUrl ? { NOMIK_ORACLE_GEMINI_BASE_URL: oracle.geminiBaseUrl } : {}),
        ...(oracle.geminiModel ? { NOMIK_ORACLE_GEMINI_MODEL: oracle.geminiModel } : {}),
        ...(oracle.openaiKey ? { NOMIK_ORACLE_OPENAI_KEY: oracle.openaiKey } : {}),
        ...(oracle.openaiBaseUrl ? { NOMIK_ORACLE_OPENAI_BASE_URL: oracle.openaiBaseUrl } : {}),
        ...(oracle.openaiModel ? { NOMIK_ORACLE_OPENAI_MODEL: oracle.openaiModel } : {}),
        ...(oracle.codexKey ? { NOMIK_ORACLE_CODEX_KEY: oracle.codexKey } : {}),
        ...(oracle.codexBaseUrl ? { NOMIK_ORACLE_CODEX_BASE_URL: oracle.codexBaseUrl } : {}),
        ...(oracle.codexModel ? { NOMIK_ORACLE_CODEX_MODEL: oracle.codexModel } : {}),
      } : {}),
      AGENT_API_TOKEN: opts.agentApiToken,
      WORKSPACES_API_URL: this.workspacesApiUrl,
      // Lets the in-container MCP server reach runtime-api for the persona_update
      // `provider` switch (POST /api/sandbox/agents/:id/recreate).
      RUNTIME_API_URL: this.runtimeApiUrl,
      // MULTILINGUAL Phase 3b — forward the active local embedder so agent-worker's skills-context
      // selects the embedder-aware semantic floors (bge-m3 cosines run higher than nomic's, so the
      // nomic floor would over-push). Forwarded from the runtime-api host env (same pattern as
      // FLEET_AUTO_MODE just below) so the cutover is a flag flip + fleet recreate. Unset → the
      // agent-worker default (nomic floors), exact prior behavior.
      ...(process.env.KNOWLEDGE_EMBEDDER ? { KNOWLEDGE_EMBEDDER: process.env.KNOWLEDGE_EMBEDDER } : {}),
      AUTONOMOUS: opts.autonomous ? 'true' : 'false',
      // D-PERS-2 (AGENT-RUNTIME-REFERENCE.md §17) — AGENT_PERSONA env injection RETIRED. Persona
      // is now sourced live from agents-api via the authenticated workspaces-api endpoint at
      // entrypoint phase 2 (render-persona.ts source-2: workspaces-api fetch with
      // AGENT_API_TOKEN). The render-persona env path (source-1) still recognizes AGENT_PERSONA
      // for back-compat with any external tooling that injects it; runtime-api no longer does.
      // The plaintext env vehicle was the spec's primary "not the source of truth" complaint;
      // persona.json on the durable bind remains as a refresh-on-boot cache (D-PERS-3 design).
      ANTHROPIC_MODEL: opts.anthropicModel,
      AGENT_MODEL: opts.modelEnv,
      // Oracle picks engine via NOMIK_ORACLE_ENGINE (default 'claude'); specialists use the
      // persona/policy-derived engineEnv. The previously-pinned 'oracle-hosted' wrapper engine
      // was dissolved 2026-05-31 — oraclePrep now augments openSession opts in-process.
      AGENT_ENGINE: isOracle
        ? oracle.engine.toLowerCase()
        : opts.engineEnv,
      // Engine-default floors (last-resort fallback when persona.model AND AGENT_MODEL are both
      // unset). Forwarded from runtime-api host env so the operator can retune without rebuilding
      // the image. Empty string is fine — the engines fall through to their hardcoded fallback
      // constants in that case (oracle defaults sonnet-4-6 via oraclePrep, specialist haiku-4-5).
      ORACLE_MODEL_DEFAULT: oracle.modelDefault,
      FLEET_MODEL_DEFAULT: oracle.fleetModelDefault,
      // 🧭 AUTO MODEL ROUTING — 'auto'/'eco' let the engine scale model + effort per turn within
      // AGENT_MODEL's provider lane ('eco' biases to cheapest); 'fixed' pins to AGENT_MODEL. The mode
      // is derived at the call site from persona.modelMode/autoModel + the FLEET_AUTO_MODE kill switch.
      AGENT_MODEL_MODE: opts.modelMode,
      // AGENT_MODE drives the cost-ledger tag in agent-worker. Oracle gets 'managed'
      // (Nomik-paid); specialists leave it unset → host default 'byok' for non-openai engines
      // (ENGINE_NAME==='openai' → 'local').
      ...(isOracle ? { AGENT_MODE: 'managed' } : {}),
      // next-UX P4 frame 22 (A3c) — the external brain's endpoint. The externalEngine reads it as its
      // baseURLEnvVar (requireBaseURL → a missing one is a clear per-turn error, never a silent OpenAI
      // fallback). NO secret rides alongside (unauthenticated v1; the no-credential-leak invariant).
      ...(opts.externalAgentUrl ? { EXTERNAL_AGENT_URL: opts.externalAgentUrl } : {}),
      // ORACLE-UNIFICATION (§5 P3+P4): canonical AGENT_KIND only. agent-worker writes `kind`
      // into AGENT_REGISTRY (powers agent_describe) — registry heartbeat moved out of retired
      // persistent-daemon in SANDBOX-MEMORY-DIET Phase 1. agent-worker picks the right eager
      // tool projection (specialist vs oracle).
      AGENT_KIND: opts.kind,
      WORKSPACE_ID: opts.workspaceId,
      OPERATOR_USER_ID: opts.operatorUserId,
      OPERATOR_NAME: opts.operatorUserName,
      // D45 — operator context-prefs (omitted when none, so the prompt stays byte-identical).
      ...(opts.operatorContextPrefsJson ? { OPERATOR_CONTEXT_PREFS_JSON: opts.operatorContextPrefsJson } : {}),
      // Make-before-break (AGENT-GRACEFUL-LIFECYCLE.md §8.2): 'gated' → the worker boots hot but
      // doesn't pull the inbox until an `activate` control. Omitted entirely otherwise (the worker
      // defaults to active: `WORKER_ACTIVATION !== 'gated'`), so existing sessions are unchanged.
      ...(opts.workerActivation === 'gated' ? { WORKER_ACTIVATION: 'gated' } : {}),
      // Sentry fleet-wide observability (docs/specs/AGENT-RUNTIME/SENTRY-INTEGRATION.md).
      // Read from runtime-api's centralized appEnv (boot-cached) — these are fleet-config, NOT per-workspace.
      // Unset → sandbox boots with empty values → instrument.cjs no-ops by design (D-SEN-2).
      // SENTRY_RELEASE is also baked into the image at build time (Dockerfile ENV); the env-passed
      // value overrides the baked one when set, useful for staging-vs-prod differentiation.
      //
      // SANDBOX_SENTRY_DSN takes precedence so the sandbox reports to the `agent-worker` Sentry
      // project, not the runtime-api project (each surface has its own project per ASK-1). The
      // SENTRY_DSN fallback exists so a single-DSN dev setup still works — but in production
      // SANDBOX_SENTRY_DSN MUST be set or the agent fleet's events cluster under runtime-api.
      ...(appEnv.sentry.sandboxDsn ? { SENTRY_DSN: appEnv.sentry.sandboxDsn } :
         appEnv.sentry.dsn ? { SENTRY_DSN: appEnv.sentry.dsn } : {}),
      ...(appEnv.sentry.env ? { SENTRY_ENV: appEnv.sentry.env } : {}),
      ...(appEnv.sentry.release ? { SENTRY_RELEASE: appEnv.sentry.release } : {}),
      ...(appEnv.sentry.userAuthToken ? { SENTRY_USER_AUTH_TOKEN: appEnv.sentry.userAuthToken } : {}),
      ...(appEnv.sentry.org ? { SENTRY_ORG: appEnv.sentry.org } : {}),
      // SANDBOX_SENTRY_PROJECT takes precedence: the sandbox is `agent-worker`, not the
      // runtime-api project that owns SENTRY_PROJECT in runtime-api's own .env.
      ...(appEnv.sentry.sandboxProject ? { SENTRY_PROJECT: appEnv.sentry.sandboxProject } :
         appEnv.sentry.project ? { SENTRY_PROJECT: appEnv.sentry.project } : {}),
    };
  }

  private async validateSandbox(sandboxId: string, agentId: string, cliType: string | undefined, autonomous: boolean, persona: Record<string, unknown> | undefined, model: string | undefined, engine: string | undefined, workspaceId: string, operatorUserId: string, operatorUserName: string, kind: 'oracle' | 'specialist' = 'specialist', workerActivation?: 'gated', externalAgentEndpoint?: string): Promise<{
    success: boolean;
    containerId?: string; // Return the container ID for later use
    response?: CreateSessionResponse;
  }> {
    // WS3 step 3 — the inline Opus→Sonnet cap is hoisted to ModelPolicy (the
    // single chokepoint, locked decision §218). Resolution still flows:
    // request → persona → host env → Sonnet default. ANTHROPIC_MODEL stays a
    // Claude-side shim (the interactive `claude` CLI / back-compat); non-
    // Claude engines fall back to Sonnet for that slot.
    const policy = ModelPolicy.resolve({
      requestedModel: model,
      requestedEngine: engine,
      persona,
      envModel: appEnv.agentModel
    });
    // WS-ISO bullet #4 + WS-CONNECTORS-LLM (2026-05-24) — provider keys come from the per-workspace
    // connector_binding precedence walk (vault read under the hood). Empty when no active LLM
    // binding exists for the kind; agent fails at API-call time (visible signal), no host-env
    // fallback.
    //
    // Oracle sessions don't use these env vars — oraclePrep (in-sandbox) reads
    // NOMIK_ORACLE_{ENGINE-or-PROVIDER}_KEY (platform-level secret, NOT vault) at openSession.
    // We skip the vault round-trip for that path. WS-CONNECTORS-LLM-2026-05-31 T-002 —
    // `getProviderConfig` returns `{ apiKey, baseURL? }` so a workspace can bind an
    // anthropic-compatible endpoint (e.g. DeepSeek's https://api.deepseek.com/anthropic) by
    // storing baseURL alongside apiKey in the vault. The Anthropic SDK in the worker already
    // honors `baseURL` (claude.engine.ts:209-213).
    const isOracle = kind === 'oracle';
    // next-UX P4 frame 22 (A3c) — external-brain agents skip the per-workspace LLM-vault walk entirely
    // (like the Oracle): their brain is the external endpoint, not a workspace LLM connector, so there is
    // no provider key to resolve. engineEnv/modelEnv are forced to the external lane below.
    const isExternal = engine === 'external';
    const [anthropicConfig, openaiApiKey, googleApiKey, deepseekConfig] = (isOracle || isExternal)
      ? [{ apiKey: '' } as { apiKey: string; baseURL?: string }, '', '', { apiKey: '' } as { apiKey: string; baseURL?: string }]
      : await Promise.all([
          this.vaultReader.getProviderConfig(workspaceId, 'anthropic', operatorUserId),
          this.vaultReader.getProviderKey(workspaceId, 'openai', operatorUserId),
          this.vaultReader.getProviderKey(workspaceId, 'google', operatorUserId),
          this.vaultReader.getProviderConfig(workspaceId, 'deepseek', operatorUserId),
        ]);
    // D45 — the operator's context-prefs (detail_level / altitude / quiet_hours / autonomy_dial /
    // nudges), injected as OPERATOR_CONTEXT_PREFS_JSON so the worker actually adapts replies to them
    // (the consumer already ships in the image). undefined (no reader, no prefs, or a read failure)
    // → no env var → byte-identical prompt. Resolved once here; applied to all three create paths.
    const operatorContextPrefsJson = this.operatorPrefsReader
      ? await this.operatorPrefsReader.getEnvJson(workspaceId, operatorUserId)
      : undefined;
    // Specialist LLM-channel resolution (precedence rule extracted to a pure, unit-tested helper).
    // An active `deepseek` binding wins over `anthropic` and routes the specialist agent through
    // the claude engine on DeepSeek's Anthropic-compatible endpoint; otherwise the ModelPolicy /
    // anthropic-binding defaults stand. The Oracle is unaffected (it reads NOMIK_ORACLE_* from
    // host env, never connectors). See resolveFleetLlmChannel.ts.
    // LLM-INTEGRATION-UNIFIED per-agent pin: the agent's persona may name a specific LLM
    // connector kind (e.g. 'groq', 'mistral', 'custom_llm', …) — any of the top-20 presets or a
    // custom endpoint. Resolve THAT binding's vault config so the agent routes to its own
    // provider. The Oracle never pins (host env only).
    const pinnedKind = typeof persona?.provider === 'string' ? (persona.provider as string).trim() : '';
    const pinnedConfig = pinnedKind && !isOracle && !isExternal
      ? await this.vaultReader.getProviderConfig(workspaceId, pinnedKind, operatorUserId)
      : { apiKey: '' as string, baseURL: undefined as string | undefined, model: undefined as string | undefined, engine: undefined as string | undefined };
    const pinned = pinnedConfig.apiKey
      ? { engine: pinnedConfig.engine, apiKey: pinnedConfig.apiKey, baseURL: pinnedConfig.baseURL, model: pinnedConfig.model }
      : undefined;

    const channel = resolveFleetLlmChannel({
      kind,
      anthropic: anthropicConfig,
      deepseek: deepseekConfig,
      policyModel: policy.model,
      policyEngine: policy.engine,
      pinned,
    });
    // Route the channel credential to the engine's env var. Without a pin this is
    // the existing claude-lane behavior (channel.apiKey → ANTHROPIC_API_KEY). With
    // a pin, the pinned key goes to the engine's slot; baseURL always rides the
    // universal ANTHROPIC_BASE_URL override the worker applies to every engine.
    let anthropicApiKey = channel.apiKey;
    let anthropicBaseURL = channel.baseURL;
    let openaiApiKeyResolved = openaiApiKey;
    let googleApiKeyResolved = googleApiKey;
    if (pinned) {
      if (channel.engine === 'gemini') {
        googleApiKeyResolved = channel.apiKey;
        anthropicApiKey = '';
      } else if (channel.engine === 'claude') {
        anthropicApiKey = channel.apiKey;
        anthropicBaseURL = channel.baseURL;
      } else {
        // codex / openai / openaiCompat — OpenAI-format lane.
        openaiApiKeyResolved = channel.apiKey;
        anthropicApiKey = '';
        anthropicBaseURL = channel.baseURL;
      }
    }
    // External-brain (A3c): force the external engine + a model passthrough (the brain may ignore it);
    // never resolve to the claude-lane default the empty-config channel would return.
    const modelEnv = isExternal ? (model || 'external') : channel.model;
    const engineEnv = isExternal ? 'external' : channel.engine;
    // 🧭 AUTO MODEL ROUTING — resolve the per-turn routing mode once (fleet-wide default 'auto').
    // Forced to 'fixed' for the external lane (auto is meaningless), the FLEET_AUTO_MODE=0 global kill
    // switch, or a per-agent opt-out (persona.autoModel===false or persona.modelMode==='fixed'); 'eco'
    // when the agent picked the cost-minimizing mode; else 'auto'.
    const agentModelMode: 'auto' | 'eco' | 'fixed' =
      (isExternal || process.env.FLEET_AUTO_MODE === '0' || persona?.autoModel === false || persona?.modelMode === 'fixed')
        ? 'fixed'
        : (persona?.modelMode === 'eco' ? 'eco' : 'auto');
    const anthropicModel = ModelPolicy.anthropicShimModel(modelEnv);

    // LLM-INTEGRATION-UNIFIED — make the per-agent pin DURABLE. A fleet agent
    // pinned to an openai-compat/custom provider can't be reconstructed from the
    // engine+model columns alone (engine 'codex' is ambiguous across Groq/OpenRouter/
    // …), so persist the resolved engine+model AND the connector kind into
    // agent.persona.provider. StartAgentUseCase reads agent.persona to build the
    // next spawn, so the pin survives respawn instead of reverting to the claude
    // lane. Fleet only (oracle reads NOMIK_ORACLE_* at call time). Fire-and-forget,
    // idempotent (the reconcile UPDATE is a no-op when nothing drifted).
    if (!isOracle && pinnedKind && this.agentsApiRuntimeConfigClient) {
      void this.agentsApiRuntimeConfigClient
        .reconcile({ agentId, workspaceId, engine: engineEnv, model: modelEnv, provider: pinnedKind })
        .then((r) => {
          if (r.changed) this.logger.info('fleet.pin.reconciled', { agentId, workspaceId, provider: pinnedKind, engine: engineEnv, model: modelEnv });
        })
        .catch((err: Error) => this.logger.warn('fleet.pin.reconcile_failed', { agentId, workspaceId, provider: pinnedKind, err: err.message }));
    }

    // Platform-level Oracle secret — read once per call via liveEnv.oracle() so an operator
    // who rotates the deployment env picks up the new key on the next session-create without
    // a process restart (§oracle-secret-rotation contract). Empty for specialist sessions.
    const nomikOracleAnthropicKey = isOracle
      ? liveEnv.oracle().anthropicKey ?? ''
      : '';
    // WS6 Phase 2 — mint a short-lived JWT for the agent's principal so the
    // in-container MCP servers (mem0/agent-server) can call workspaces-api over
    // HTTP authenticated as the agent. Best-effort: a missing principal or
    // signing key surfaces in logs; the container still boots, but the
    // knowledge HTTP path 401s until the cutover is operational.
    const agentDisplayName = (persona?.name as string | undefined) || agentId;
    const minted = this.agentJwtMinter
      ? await this.agentJwtMinter.mintForAgent(agentId, workspaceId, agentDisplayName)
      : null;
    const agentApiToken = minted?.token ?? '';
    // The agent's PRINCIPAL id (identity.principals.id) — distinct from the agent
    // METADATA id (AGENT_ID). workspaces-api stamps every server-derived requesterId
    // with the principal id (req.principal.id), so in-sandbox tools that self-scope on
    // requesterId (approval_get / approval_list) MUST compare against this id, not
    // AGENT_ID. Injected as AGENT_PRINCIPAL_ID below. Known foot-gun: the metadata-id
    // vs principal-id split (see ConnectorsController.ts:2697,2823). Empty when no
    // principal/key resolved — the in-container guard then falls back to AGENT_ID.
    const agentPrincipalId = minted?.principalId ?? '';
    // Persona (identity/skills/org) is delivered as an env var; the in-container init script writes it to
    // $AGENT_MEMORY/persona.json on boot. Bake the RESOLVED model AND engine in so a later bare recreate
    // recovers both from persona.json (RecreateAgentUseCase) instead of silently falling back to defaults —
    // without engine here, recreating a non-Claude pilot (codex/gemini) would reset it to 'claude' and break it.
    // D-PERS-2: AGENT_PERSONA env injection retired — render-persona fetches from workspaces-api
    // at entrypoint phase 2. The `persona` arg here is still used downstream for the agent
    // display-name lookup (line 306) and metadata routing; just not packaged into a JSON env blob.
    // For development, we allow using container IDs directly as sandbox IDs
    // This enables using existing Docker containers without database entries
    const allowDirectContainerAccess = appEnv.nodeEnv === 'development';

    if (allowDirectContainerAccess) {
      // Check if it's a running Docker container
      const isContainer = await this.containerService.isContainerRunning(sandboxId);
      if (isContainer) {
        this.logger.info('container.found_running_dev', { sandboxId });
        return { success: true, containerId: sandboxId };
      }
    }

    // Standard sandbox validation
    let sandbox = await this.sandboxRepository.findById(createSandboxId(sandboxId));

    if (!sandbox) {
      // Create a new sandbox with AI runtime image
      this.logger.info('sandbox.creating', { sandboxId });
      const { Sandbox, DEFAULT_SANDBOX_CONFIG } = await import('../../../domain/entities/Sandbox');

      sandbox = Sandbox.create(
        createSandboxId(sandboxId),
        agentId, // Use the agent ID from the request (already a UUID string)
        DEFAULT_SANDBOX_CONFIG // This uses agentworkspace/agent-runtime:latest
      );

      // Create the Docker container for this new sandbox
      this.logger.info('container.creating', { sandboxId, image: AGENT_IMAGE });
      const containerName = `sandbox-${sandboxId}`;
      const workspacePath = `/workspace/${sandboxId}`;

      const containerOptions = {
        image: AGENT_IMAGE,
        name: containerName,
        // No command override - use Docker ENTRYPOINT + CMD naturally
        resources: sandbox.configuration.resources,
        security: sandbox.configuration.security,
        networking: sandbox.configuration.networking,
        volumes: {
          workspacePath,
          bindMounts: []
        },
        environment: this.buildContainerEnvironment({
          agentId, agentPrincipalId, sandboxId, cliType, autonomous,
          anthropicApiKey, anthropicBaseURL, openaiApiKey: openaiApiKeyResolved, googleApiKey: googleApiKeyResolved, nomikOracleAnthropicKey,
          anthropicModel, modelEnv, engineEnv,
          workspaceId, operatorUserId, operatorUserName, agentApiToken,
          operatorContextPrefsJson,
          kind, workerActivation,
          // 🧭 AUTO MODEL ROUTING — fleet-wide default ON; opt out per-agent (persona.autoModel=false),
          // globally (FLEET_AUTO_MODE=0), or for the external lane (auto is meaningless there).
          modelMode: agentModelMode,
          externalAgentUrl: externalAgentEndpoint,
        }),
      };

      try {
        const containerInfo = await this.containerService.createContainer(containerOptions);
        await this.containerService.startContainer(containerInfo.containerId);
        const containerId = containerInfo.containerId;

        // Transition through STARTING → RUNNING so subsequent sessions reuse this
        // container instead of recreating (and leaking) one.
        sandbox.markAsStarting(containerId);
        sandbox.markAsRunning(workspacePath);

        // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.1 — stamp identity from OCI labels
        // before persisting so the workspace-web profile renders the version
        // immediately, without waiting on the worker's self-report.
        await this.captureImageIdentity(sandbox, containerId, AGENT_IMAGE);

        await this.sandboxRepository.save(sandbox);
        this.logger.info('sandbox.created', { sandboxId, containerId });

        // CRITICAL: Return the actual container ID from creation
        return { success: true, containerId };
      } catch (error) {
        this.logger.error('container.create.failed', {
          sandboxId,
          err: error instanceof Error ? error.message : String(error),
        });
        return {
          success: false,
          response: CreateSessionResponse.containerNotAvailable(`Failed to create container: ${error instanceof Error ? error.message : 'Unknown error'}`)
        };
      }
    }

    // Check if the container still exists (reconciliation)
    if (sandbox.containerId) {
      const containerExists = await this.containerService.isContainerRunning(sandbox.containerId);
      if (!containerExists) {
        this.logger.warn('container.vanished', {
          containerId: sandbox.containerId,
          sandboxId,
        });
        // Auto-recreate the container with the AI runtime image
        this.logger.info('container.recreating', { sandboxId, reason: 'vanished' });

        try {
          // Create a new container for this sandbox with AI runtime image
          const containerName = `agent-${sandbox.agentId}-sandbox-${sandbox.id.value}`;
          const workspacePath = `/workspace/${sandbox.id.value}`;

          const containerOptions = {
            image: AGENT_IMAGE,
            name: containerName,
            // No command override - use Docker ENTRYPOINT + CMD naturally
            resources: sandbox.configuration.resources,
            security: sandbox.configuration.security,
            networking: sandbox.configuration.networking,
            volumes: {
              workspacePath,
              bindMounts: []
            },
            environment: this.buildContainerEnvironment({
              agentId: sandbox.agentId,
              agentPrincipalId,
              sandboxId: sandbox.id.value,
              cliType, autonomous,
              anthropicApiKey, anthropicBaseURL, openaiApiKey: openaiApiKeyResolved, googleApiKey: googleApiKeyResolved, nomikOracleAnthropicKey,
              anthropicModel, modelEnv, engineEnv,
              workspaceId, operatorUserId, operatorUserName, agentApiToken,
              operatorContextPrefsJson,
              kind,
              modelMode: agentModelMode,
              externalAgentUrl: externalAgentEndpoint,
            }),
          };

          const containerInfo = await this.containerService.createContainer(containerOptions);
          await this.containerService.startContainer(containerInfo.containerId);
          const newContainerId = containerInfo.containerId;

          // Container vanished out-of-band; reset to a startable state, then run.
          if (sandbox.canStop()) { sandbox.markAsStopping(); sandbox.markAsStopped(); }
          sandbox.markAsStarting(newContainerId);
          sandbox.markAsRunning(workspacePath);
          // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.1 — fresh container = fresh image identity.
          await this.captureImageIdentity(sandbox, newContainerId, AGENT_IMAGE);
          await this.sandboxRepository.save(sandbox);

          this.logger.info('container.recreated', { sandboxId, containerId: newContainerId });
          return { success: true, containerId: newContainerId };
        } catch (error) {
          this.logger.error('container.recreate.failed', {
            sandboxId,
            err: error instanceof Error ? error.message : String(error),
          });
          return {
            success: false,
            response: CreateSessionResponse.containerNotAvailable(sandbox.containerId || '')
          };
        }
      }
    }

    if (!sandbox.isRunning) {
      // Try to start the sandbox
      this.logger.info('sandbox.starting', { sandboxId });
      try {
        // Create and start a new container for this sandbox with AI runtime image
        const containerName = `agent-${sandbox.agentId}-sandbox-${sandbox.id.value}`;
        const workspacePath = `/workspace/${sandbox.id.value}`;

        const containerOptions = {
          image: AGENT_IMAGE,
          name: containerName,
          // No command override - use Docker ENTRYPOINT + CMD naturally
          resources: sandbox.configuration.resources,
          security: sandbox.configuration.security,
          networking: sandbox.configuration.networking,
          volumes: {
            workspacePath,
            bindMounts: []
          },
          environment: this.buildContainerEnvironment({
            agentId: sandbox.agentId,
            agentPrincipalId,
            sandboxId: sandbox.id.value,
            cliType, autonomous,
            anthropicApiKey, anthropicBaseURL, openaiApiKey: openaiApiKeyResolved, googleApiKey: googleApiKeyResolved, nomikOracleAnthropicKey,
            anthropicModel, modelEnv, engineEnv,
            workspaceId, operatorUserId, operatorUserName, agentApiToken,
            operatorContextPrefsJson,
            kind,
            modelMode: agentModelMode,
            externalAgentUrl: externalAgentEndpoint,
          }),
        };

        const containerInfo = await this.containerService.createContainer(containerOptions);
        await this.containerService.startContainer(containerInfo.containerId);
        const containerId = containerInfo.containerId;
        if (sandbox.canStop()) { sandbox.markAsStopping(); sandbox.markAsStopped(); }
        sandbox.markAsStarting(containerId);
        sandbox.markAsRunning(workspacePath);
        // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.1 — restart-stopped path also runs on the current image.
        await this.captureImageIdentity(sandbox, containerId, AGENT_IMAGE);
        await this.sandboxRepository.save(sandbox);
        this.logger.info('sandbox.started', { sandboxId, containerId });
        return { success: true, containerId };
      } catch (error) {
        this.logger.error('sandbox.start.failed', {
          sandboxId,
          err: error instanceof Error ? error.message : String(error),
        });
        return {
          success: false,
          response: CreateSessionResponse.containerNotAvailable(sandbox.containerId || '')
        };
      }
    }

    // Return the container ID from the sandbox
    return { success: true, containerId: sandbox.containerId || sandbox.id.value };
  }

  private async checkSessionLimits(agentId: string): Promise<{
    success: boolean;
    response?: CreateSessionResponse;
  }> {
    const activeSessions = await this.sessionRepository.findActiveByAgentId(agentId);

    if (activeSessions.length >= this.maxSessionsPerAgent) {
      return {
        success: false,
        response: CreateSessionResponse.sessionLimitExceeded(agentId, activeSessions.length, this.maxSessionsPerAgent)
      };
    }

    return { success: true };
  }

  private buildSessionConfiguration(request: CreateSessionRequest): SessionConfiguration {
    const config = {
      ...DEFAULT_SESSION_CONFIG,
      ...request.configuration
    };

    // Normalize shell to use bash - CLI will be set via environment variables
    config.shell = this.normalizeShell(config.shell);

    return config;
  }

  private async startSessionContainer(session: SandboxSession, containerId: string, cliType?: string): Promise<{
    success: boolean;
    containerId?: string;
    response?: CreateSessionResponse;
  }> {
    try {
      // Use the container ID passed from validateSandbox
      if (!containerId) {
        return {
          success: false,
          response: CreateSessionResponse.containerNotAvailable(`Container not available for sandbox: ${session.sandboxId}`)
        };
      }

      // Verify the container is running. startContainer already polled it to 'running';
      // if it's no longer running here it exited/crashed post-start — inspect it so the
      // failure carries the actual reason (exit code / OOM) instead of an opaque "not
      // running" (the symptom that left runtime-vault-container-e2e undebuggable).
      const isRunning = await this.containerService.isContainerRunning(containerId);
      if (!isRunning) {
        const state = await this.containerService.inspectContainer(containerId).catch(() => null);
        const detail = state
          ? `container status=${state.status}`
          : 'container not found (removed or never created)';
        this.logger.error('session.container.not_running', { containerId, sandboxId: session.sandboxId, detail });
        return {
          success: false,
          response: CreateSessionResponse.containerNotAvailable(containerId, detail)
        };
      }

      // F3 (WS-CONTAINER PR2): the prior `docker exec bash -c "export CLI_TYPE=..."`
      // dance was dead — `export` in a detached exec runs in a subshell that exits
      // immediately, so the env var never persists on the container. CLI_TYPE is
      // already threaded via the container's env at create-time
      // (DockerContainerService.buildDockerConfig).

      // Return the container ID
      return {
        success: true,
        containerId
      };

    } catch (error) {
      return {
        success: false,
        response: CreateSessionResponse.containerNotAvailable(`Failed to access container: ${error instanceof Error ? error.message : 'Unknown error'}`)
      };
    }
  }

  private async createTerminalSession(session: SandboxSession, containerId: string): Promise<{
    success: boolean;
    ptyId?: string;
    response?: CreateSessionResponse;
  }> {
    try {
      // Create PTY process directly for the container
      const ptyProcess = await this.ptyService.createPty({
        containerId,
        sessionId: session.id.value,
        agentId: session.agentId,
        shell: session.configuration.shell,
        dimensions: session.configuration.dimensions,
        environment: session.configuration.environment,
        workingDirectory: session.configuration.workingDirectory
      });

      return {
        success: true,
        ptyId: ptyProcess.ptyId
      };

    } catch (error) {
      return {
        success: false,
        response: CreateSessionResponse.terminalCreationFailed(error instanceof Error ? error.message : 'Unknown error')
      };
    }
  }

  // Normalize shell to use the requested shell or default to bash
  private normalizeShell(shell?: string): string {
    // If a specific shell is requested (like Claude CLI), use it
    // Otherwise default to bash
    if (shell && (shell.includes('claude') || shell.includes('gemini') || shell.includes('gpt'))) {
      return shell; // Keep AI agent shells as-is
    }
    return shell || '/bin/bash';
  }

  // Cleanup expired sessions (should be called by a background job)
  async cleanupExpiredSessions(): Promise<void> {
    const expiredSessions = await this.sessionRepository.findStaleSessions(this.sessionTimeoutMinutes);

    for (const session of expiredSessions) {
      try {
        // Terminate PTY process if it exists
        if (session.ptyId) {
          await this.ptyService.killPty(session.ptyId);
        }

        // Stop container if it exists
        if (session.containerId) {
          await this.containerService.stopContainer(session.containerId);
          await this.containerService.removeContainer(session.containerId);
        }

        // Mark session as terminated
        session.terminate();
        await this.sessionRepository.save(session);

      } catch (error) {
        this.logger.error('session.cleanup.failed', {
          sessionId: session.id.value,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}