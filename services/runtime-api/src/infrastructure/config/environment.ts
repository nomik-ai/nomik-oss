// 🟡 INFRASTRUCTURE LAYER - centralized env config for runtime-api.
//
// process.env is read ONLY here (SERVICE-ARCHITECTURE-CANONICAL.md §5); env var
// names + defaults are unchanged. Populated incrementally per W8 batch — auth/http
// now; messaging/docker/oracle/session + the boot/DIContainer config follow.

import os from 'os';
import path from 'path';

const env = process.env;

export const appEnv = {
  services: {
    agentsApiUrl: env.AGENTS_API_URL || 'http://localhost:3102',
    workspaceServiceUrl: env.WORKSPACE_SERVICE_URL || 'http://localhost:3103',
    // In-container MCP-server targets — docker-DNS defaults (distinct from the
    // localhost-default workspaceServiceUrl above; same WORKSPACES/RUNTIME_API_URL vars).
    workspacesApiUrl: env.WORKSPACES_API_URL || 'http://workspaces-api:3103',
    runtimeApiUrl: env.RUNTIME_API_URL || 'http://runtime-api:3104',
  },
  s2s: {
    adminTimeoutMs: Number(env.S2S_AGENT_ADMIN_TIMEOUT_MS || 15_000),
    hireTimeoutMs: Number(env.S2S_HIRE_TIMEOUT_MS || 30_000),
    runtimeConfigTimeoutMs: Number(env.S2S_RUNTIME_CONFIG_TIMEOUT_MS || 3_000),
  },
  jwt: {
    agentSignerTtlMs: Number(env.AGENT_JWT_SIGNER_TTL_MS) || 5 * 60 * 1000,
    agentTtl: env.AGENT_JWT_TTL || '24h',
    wifSignerTtlMs: Number(env.WIF_SIGNER_TTL_MS) || 5 * 60 * 1000,
  },
  nats: {
    url: env.NATS_URL || 'nats://localhost:4222',
    // Same env var, different default: the URL passed INTO a container reaches
    // NATS via the Docker bridge IP, not localhost.
    containerUrl: env.NATS_URL || 'nats://172.20.0.1:4222',
    // Explicit monitoring URL override; when unset the observability route
    // derives http://host:8222 from `url` above.
    monitoringUrl: env.NATS_MONITORING_URL,
  },
  squad: {
    orchestratorRoles: env.SQUAD_ORCHESTRATOR_ROLES || 'orchestrat|lead',
    roleTiers: env.SQUAD_ROLE_TIERS || 'principal|orchestrat|architect;lead|manager;senior',
    structureRoles: env.SQUAD_STRUCTURE_ROLES || 'manager|orchestrator|principal|lead',
    pipelineJson: env.SQUAD_PIPELINE_JSON,
    pipelineFile: env.SQUAD_PIPELINE_FILE,
  },
  runtimeImage: env.AGENT_RUNTIME_IMAGE || 'agentworkspace/sandbox:latest',
  activityScanCap: Number(env.AGENT_ACTIVITY_SCAN_CAP || 5000),
  ws: {
    authRecheckMs: Number(env.WS_AUTH_RECHECK_MS) || 30_000,
    channelMaxBuffered: Number(env.WS_CHANNEL_MAX_BUFFERED) || (1 << 20),
  },
  recreate: {
    readyDeadlineMs: Number(env.RECREATE_READY_DEADLINE_MS || 150_000),
    readyPollMs: Number(env.RECREATE_READY_POLL_MS || 2_000),
  },
  browserUnit: {
    maxAgeMs: Number(env.BROWSER_UNIT_MAX_AGE_MS ?? 20 * 60 * 1000),
    gateUrl: env.BROWSER_GATE_URL ?? 'http://runtime-api:3104/internal/browser-gate',
    // Capture endpoint sits next to the gate; when unset the controller derives
    // it from the resolved gate URL so the two stay in lockstep.
    captureUrl: env.BROWSER_CAPTURE_URL,
    // FULL-AUTO consent (operator choice): every ensured browser unit is granted an attended lease
    // automatically, so consequential actions (click/type/fetch/download) work without a separate
    // human grant. The Chrome "Nomik Bridge is debugging this browser" bar remains the live signal.
    // Set BROWSER_AUTO_ATTENDED=false to require an explicit attended grant again.
    autoAttended: env.BROWSER_AUTO_ATTENDED !== 'false',
  },
  sharedWorkspacePath: env.SHARED_WORKSPACE_PATH || path.join(os.homedir(), 'agent-workspace-shared'),
  gateway: {
    rosterOfflineTtlMs: Number(env.AGENT_ROSTER_OFFLINE_TTL_MS || 10 * 60_000),
  },
  sop: {
    stallEscalateMs: Number(env.STALL_ESCALATE_MS || 600_000),
    approvalRemindMs: Number(env.APPROVAL_REMIND_MS || 600_000),
    approvalEscalateMs: Number(env.APPROVAL_ESCALATE_MS || 1_800_000),
    sweepIntervalMs: Number(env.SOP_SWEEP_INTERVAL_MS || 60_000),
  },
  roster: {
    runningWindowMs: Number(env.AGENT_RUNNING_WINDOW_MS || 20_000),
    idleWindowMs: Number(env.AGENT_IDLE_WINDOW_MS || 35_000),
  },
  docker: {
    socket: env.DOCKER_SOCKET,
    host: env.DOCKER_HOST,
    home: env.HOME || `/Users/${env.USER}`,
    dataRoot: env.DOCKER_DATA_ROOT || '/var/lib/docker',
    tenantNetworkIsolation: env.TENANT_NETWORK_ISOLATION === 'true',
    browserUnitImage: env.BROWSER_UNIT_IMAGE ?? 'nomik/browser-unit:latest',
    browserUnitRuntime: env.BROWSER_UNIT_RUNTIME ?? 'runsc',
    browserUnitLeaseMs: Number(env.BROWSER_UNIT_LEASE_MS ?? 10 * 60 * 1000),
    defaultAiProvider: env.DEFAULT_AI_PROVIDER || 'claude',
    localLlmEnabled: env.LOCAL_LLM_ENABLED || 'false',
    defaultLocalModels: env.DEFAULT_LOCAL_MODELS || 'llama3 codellama',
    useZsh: env.USE_ZSH || 'false',
    // Container-env pass-through: empty default lets the in-container worker apply its own.
    squadOrchestratorRoles: env.SQUAD_ORCHESTRATOR_ROLES || '',
    agentStandbyIdleMs: env.AGENT_STANDBY_IDLE_MS || '',
    emitAnalytics: env.EMIT_ANALYTICS || 'on',
    agentRegion:
      env.AGENT_REGION || env.COOLIFY_REGION || env.FLY_REGION || env.AWS_REGION || env.GCP_REGION || env.RAILWAY_REGION || '',
    previewUrlTemplateHost: env.PREVIEW_URL_TEMPLATE_HOST || 'http://{port}.{agentId}.localhost:8088',
    enableSeccompProfiles: env.ENABLE_SECCOMP_PROFILES === 'true',
    agentDockerNetwork: env.AGENT_DOCKER_NETWORK,
    enableCustomNetworks: env.ENABLE_CUSTOM_NETWORKS === 'true',
  },
  sandbox: {
    cpus: env.AGENT_SANDBOX_CPUS ?? '',
    memory: env.AGENT_SANDBOX_MEMORY,
    pidsLimit: env.AGENT_SANDBOX_PIDS_LIMIT ?? '',
  },
  agentModel: env.AGENT_MODEL,
  nodeEnv: env.NODE_ENV || '',
  // Sentry fleet config forwarded into the sandbox env (instrument.cjs no-ops when unset).
  sentry: {
    dsn: env.SENTRY_DSN,
    sandboxDsn: env.SANDBOX_SENTRY_DSN,
    env: env.SENTRY_ENV,
    release: env.SENTRY_RELEASE,
    userAuthToken: env.SENTRY_USER_AUTH_TOKEN,
    org: env.SENTRY_ORG,
    project: env.SENTRY_PROJECT,
    sandboxProject: env.SANDBOX_SENTRY_PROJECT,
  },
};

export type AppEnv = typeof appEnv;

// Live re-reads — re-read per call (hot-retune without restart) instead of
// cached at boot. Used where a value is deliberately re-evaluated each access.
export const liveEnv = {
  cascadeBudget: (): number => Number(process.env.AGENT_CASCADE_BUDGET || 40),
  // Hub services attached to every tenant network (D-TNI). Read per call —
  // a host override must apply to the NEXT network ensure without a restart
  // (and the D-TNI gate exercises exactly that per-call override).
  sharedHubServices: (): string | undefined => process.env.SHARED_HUB_SERVICES,
  // SECURITY (inbox-authority) — the s2s PUBLIC key, injected into every sandbox so the in-container
  // agent-worker can VERIFY the bound-claim `authoritySig` on privileged inbox envelopes. Public key
  // only — the PRIVATE key NEVER enters a sandbox (a sandbox verifies, never mints). Read per call so
  // a key rotation applies to the NEXT container create without a runtime-api restart.
  s2sPublicKey: (): string | undefined => process.env.SERVICE_S2S_PUBLIC_KEY,
  // Oracle (NOMIK_ORACLE_*) fleet config forwarded into the container env for oracle
  // sessions. Read fresh per session-create (NOT boot-cached) so an operator who rotates
  // a deployment secret picks up the new value on the next create without a process
  // restart (CreateSessionUseCase.ts §oracle-secret-rotation contract).
  oracle: () => ({
    engine: process.env.NOMIK_ORACLE_ENGINE ?? 'claude',
    provider: process.env.NOMIK_ORACLE_PROVIDER ?? 'anthropic',
    anthropicBaseUrl: process.env.NOMIK_ORACLE_ANTHROPIC_BASE_URL,
    anthropicModel: process.env.NOMIK_ORACLE_ANTHROPIC_MODEL,
    anthropicKey: process.env.NOMIK_ORACLE_ANTHROPIC_KEY,
    deepseekKey: process.env.NOMIK_ORACLE_DEEPSEEK_KEY,
    deepseekBaseUrl: process.env.NOMIK_ORACLE_DEEPSEEK_BASE_URL,
    deepseekModel: process.env.NOMIK_ORACLE_DEEPSEEK_MODEL,
    geminiKey: process.env.NOMIK_ORACLE_GEMINI_KEY,
    geminiBaseUrl: process.env.NOMIK_ORACLE_GEMINI_BASE_URL,
    geminiModel: process.env.NOMIK_ORACLE_GEMINI_MODEL,
    openaiKey: process.env.NOMIK_ORACLE_OPENAI_KEY,
    openaiBaseUrl: process.env.NOMIK_ORACLE_OPENAI_BASE_URL,
    openaiModel: process.env.NOMIK_ORACLE_OPENAI_MODEL,
    codexKey: process.env.NOMIK_ORACLE_CODEX_KEY,
    codexBaseUrl: process.env.NOMIK_ORACLE_CODEX_BASE_URL,
    codexModel: process.env.NOMIK_ORACLE_CODEX_MODEL,
    modelDefault: process.env.ORACLE_MODEL_DEFAULT ?? '',
    fleetModelDefault: process.env.FLEET_MODEL_DEFAULT ?? '',
  }),
};
