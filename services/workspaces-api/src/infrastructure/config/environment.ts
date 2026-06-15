// 🟡 INFRASTRUCTURE LAYER - centralized env config for workspaces-api.
//
// process.env is read ONLY here (SERVICE-ARCHITECTURE-CANONICAL.md §5); env var
// names + defaults are unchanged. Populated incrementally per W8 batch.
//
// appEnv.*  = boot-cached (read once at module load). Use for values read at
//             construction / module-init.
// liveEnv.* = re-read per call. Use where the original read process.env on every
//             request/tick — this preserves the exact read timing AND keeps the
//             env-toggling tests (e.g. provider-cloud MOCK_PROVIDER_CLOUD save/
//             restore, scheduler SUPERUSER_DATABASE_URL) working unchanged.
// dynamicEnv(key) = data-driven lookup for connector-oauth vars whose NAME comes
//             from connector config at runtime (not statically centralizable).

import os from 'os';
import path from 'path';

const env = process.env;

// int-env parse — undefined/blank → fallback; negative/non-finite → fallback.
// (lifted verbatim from WorkspaceTeardownSweeper's local parseEnvInt so the
// read + parse live together in config.)
const parseIntEnv = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// Finite-number env parse — undefined/blank/non-finite → fallback. Unlike
// parseIntEnv it accepts 0 and negatives (0 = "breaker off" is meaningful for
// the rerank breaker). Lifted verbatim from Reranker.ts's local numEnv so the
// read + parse live together in config.
const parseFiniteEnv = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

// KNOWLEDGE_SIM_FLOOR_1536 parse — undefined/blank/out-of-[0,1]/non-numeric → 0
// (no abstention). Lifted verbatim from PostgresKnowledgeRepository's
// floor1536FromEnv so the read + parse live together in config.
const parseSimFloor = (raw: string | undefined): number => {
  if (raw === undefined || raw === '') return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0;
};

// MULTILINGUAL Phase 3b — the resolved local embedder, hoisted so the bge-m3 floor default can key off
// it. The calibrated 1024-d abstention floor (qa/eval/retrieval calibration, 2026-06-14).
const KNOWLEDGE_EMBEDDER = (env.KNOWLEDGE_EMBEDDER || 'nomic-embed-text').trim().toLowerCase();
const BGE_M3_CALIBRATED_SIM_FLOOR = 0.62;
// When the embedder is flipped to bge-m3 but KNOWLEDGE_SIM_FLOOR_1024 is UNSET, default to the
// calibrated 0.62 (NOT 0) — so a cutover that forgets the floor can't silently disable abstention (the
// nomic false-positive failure migration 268 exists to fix). An explicit value (incl. "0") still wins.
const resolveSimFloor1024 = (): number => {
  const raw = env.KNOWLEDGE_SIM_FLOOR_1024;
  if (raw !== undefined && raw !== '') return parseSimFloor(raw);
  return KNOWLEDGE_EMBEDDER === 'bge-m3' ? BGE_M3_CALIBRATED_SIM_FLOOR : 0;
};

export const appEnv = {
  nats: {
    url: env.NATS_URL || 'nats://localhost:4222',
    // raw — the sweeper derives the default from its resolved natsServers host.
    monitorUrl: env.NATS_MONITOR_URL,
    sysAccountSeed: env.NATS_SYS_ACCOUNT_SEED,
    containerName: env.NATS_CONTAINER_NAME ?? 'agent-v2-nats',
    archiveRetentionMs: parseIntEnv(env.NATS_ARCHIVE_RETENTION_MS, 30 * 60 * 1000),
    streamCountWarn: parseIntEnv(env.NATS_STREAM_COUNT_WARN, 1000),
  },
  stripe: {
    secretKey: env.STRIPE_SECRET_KEY ?? null,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? null,
  },
  sharedWorkspacePath: env.SHARED_WORKSPACE_PATH ?? path.join(os.homedir(), 'agent-workspace-shared'),
  // SHARED_HUB_SERVICES — comma list, parsed once; undefined when unset so the
  // consumer falls back to its own DEFAULT_HUB_SERVICES.
  sharedHubServices: env.SHARED_HUB_SERVICES?.split(',').map((s) => s.trim()).filter(Boolean),
  web: {
    hostRatePerSec: Number(env.WEB_HOST_RATE_PER_SEC || 2),
    hostBurst: Number(env.WEB_HOST_BURST || 4),
    userAgent: env.WEB_USER_AGENT || 'Mozilla/5.0 (compatible; NomikAgent/1.0; +https://nomik.app/bot)',
  },
  approvals: {
    stuckApprovedAgeMs: parseInt(env.APPROVAL_STUCK_APPROVED_AGE_MS || `${5 * 60_000}`, 10),
    stuckCarryingOutAgeMs: parseInt(env.APPROVAL_STUCK_CARRYING_OUT_AGE_MS || `${30 * 60_000}`, 10),
    mandateStaleReservationSecs: Number(env.MANDATE_STALE_RESERVATION_SECS || 300),
  },
  knowledge: {
    ollamaUrl: env.OLLAMA_URL || 'http://localhost:11434/api/embeddings',
    // MULTILINGUAL Phase 3b (D1) — the LOCAL (Ollama) embedding model. Default stays the English-only
    // nomic-embed-text (768) until the eval-gated cutover; set KNOWLEDGE_EMBEDDER=bge-m3 to make the
    // multilingual 1024-d model the default. Trimmed/lowercased; the dim it emits (768 vs 1024) routes
    // the vector to its native column (embedding_local vs embedding_m3) in the repo. Rollback = flip
    // this back to nomic-embed-text — BUT rows WRITTEN while bge-m3 was the default live only in
    // embedding_m3, so run `pnpm backfill:m3-embeddings -- --reverse` BEFORE flipping back (re-embeds
    // those rows into embedding_local) or they go vector-search-dead until you do. The hosted OpenAI leg (1536) is unaffected — it
    // runs only for workspaces that hold an OPENAI_API_KEY and is keyed on key state, not this flag.
    embedder: KNOWLEDGE_EMBEDDER,
    simFloor1536: parseSimFloor(env.KNOWLEDGE_SIM_FLOOR_1536),
    // Per-space cosine abstention floor for the BGE-M3 (1024) space, mirrors simFloor1536. Calibrated
    // EMPIRICALLY on the bge-m3 retrieval-eval golden set (see PostgresKnowledgeRepository SIM_FLOOR).
    // Unset + embedder=bge-m3 → calibrated 0.62 (no silent-off footgun); unset otherwise → 0; explicit wins.
    simFloor1024: resolveSimFloor1024(),
    // S1 reranker selection (was read inline in domain/Reranker.ts — W8 leak).
    //   KNOWLEDGE_RERANK = (unset) | local | on → in-process ONNX cross-encoder
    //                    = off | 0 | false | identity → reranking disabled
    //                    = voyage | cohere → hosted (vault key)
    rerank: {
      mode: (env.KNOWLEDGE_RERANK ?? 'local').trim().toLowerCase(),
      // 0/blank/non-numeric → undefined (backend picks its own default budget = local 1500ms). The
      // multilingual v2-m3 cross-encoder is ~2× the base model, so warm CPU inference over the candidate
      // set can exceed 1500ms → the reranker would ALWAYS fail-open (the upgrade becomes a no-op). When
      // bge-m3 is active, default the local deadline to 4000ms so reranking actually runs. Explicit wins.
      deadlineMs:
        Number(env.KNOWLEDGE_RERANK_DEADLINE_MS) ||
        (KNOWLEDGE_EMBEDDER === 'bge-m3' ? 4000 : undefined),
      // MULTILINGUAL Phase 3b — the local cross-encoder is EMBEDDER-AWARE. The default Xenova/
      // bge-reranker-base is zh+en ONLY (measured: it scores non-en relevant pairs ~0 and even INVERTS
      // Arabic), so a non-English workspace's rerank would be noise. When bge-m3 is the embedder, default
      // to the multilingual onnx-community/bge-reranker-v2-m3-ONNX (TRUSTED HF-official ONNX port; loads
      // in-process via @huggingface/transformers, q8; measured strong cross-lingual separation). Explicit
      // KNOWLEDGE_RERANK_MODEL always wins. English-default workspaces keep the lighter base model.
      model:
        env.KNOWLEDGE_RERANK_MODEL?.trim() ||
        (KNOWLEDGE_EMBEDDER === 'bge-m3' ? 'onnx-community/bge-reranker-v2-m3-ONNX' : undefined),
      breakerThreshold: parseFiniteEnv(env.KNOWLEDGE_RERANK_BREAKER_THRESHOLD, 3),
      breakerCooldownMs: parseFiniteEnv(env.KNOWLEDGE_RERANK_BREAKER_COOLDOWN_MS, 30_000),
    },
  },
  analyticsIngestRatePerMin: Number(env.ANALYTICS_INGEST_RATE_PER_MIN) || 100,
  connectors: {
    actionTimeoutMs: Number(env.CONNECTOR_ACTION_TIMEOUT_MS || 30_000),
    // GOOGLE_WORKSPACE_POLL=0 disables the inbound poller; anything else enables.
    googleWorkspacePollEnabled: env.GOOGLE_WORKSPACE_POLL !== '0',
    // May be NaN (unset/blank) — the consumer keeps its isFinite/>0 guard.
    googleWorkspacePollIntervalMs: Number.parseInt(env.GOOGLE_WORKSPACE_POLL_INTERVAL_MS ?? '', 10),
    // env set → Number(env); env unset → undefined so the consumer falls back to
    // its own DEFAULT_RETENTION_DAYS.
    auditRetentionDays: env.CONNECTOR_AUDIT_RETENTION_DAYS ? Number(env.CONNECTOR_AUDIT_RETENTION_DAYS) : undefined,
  },
};

export type AppEnv = typeof appEnv;

// Live re-reads — re-read per call (request/tick) instead of cached at boot, so
// the original per-call timing is preserved (and env-toggling tests still work).
export const liveEnv = {
  dockerSocket: (): string | undefined => process.env.DOCKER_SOCKET,
  oracleAutostartTimeoutMs: (): number => parseInt(process.env.ORACLE_AUTOSTART_TIMEOUT_MS || '30000', 10),
  oracleReconcileTimeoutMs: (): number => parseInt(process.env.ORACLE_RECONCILE_TIMEOUT_MS || '30000', 10),
  natsOperatorSeed: (): string | undefined => process.env.NATS_OPERATOR_SEED,
  // Scheduler tick guards — these re-read each tick (presence gates whether the
  // sweep runs) and some tests set them at runtime, so they MUST stay live.
  superuserDatabaseUrl: (): string | undefined => process.env.SUPERUSER_DATABASE_URL,
  workspacesApiDigestToken: (): string | undefined => process.env.WORKSPACES_API_DIGEST_TOKEN,
  // Per-request reads (controllers).
  livekitOutboundSipAddress: (): string | undefined => process.env.LIVEKIT_OUTBOUND_SIP_ADDRESS,
  appUrl: (): string => (process.env.APP_URL || 'http://localhost:3105').replace(/\/+$/, ''),
  // Connectors per-request / test-toggled reads. MOCK_PROVIDER_CLOUD is saved/
  // restored by provider-cloud-test at runtime, so it MUST stay live.
  mockProviderCloud: (): boolean => Boolean(process.env.MOCK_PROVIDER_CLOUD),
  plaidClientId: (): string | undefined => process.env.PLAID_CLIENT_ID,
  plaidSecret: (): string | undefined => process.env.PLAID_SECRET,
  whatsappWebhookVerifyToken: (): string => process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ?? '',
  whatsappOauthClientSecret: (): string => process.env.WHATSAPP_OAUTH_CLIENT_SECRET ?? '',
  mockDocumentsDir: (): string | undefined => process.env.MOCK_DOCUMENTS_DIR,
  providerCloudPassthrough: (): string[] =>
    (process.env.PROVIDER_CLOUD_PASSTHROUGH || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Connector kinds to run against the REAL provider even under MOCK_PROVIDER_CLOUD
  // (e.g. a real Gmail connect for QA while everything else stays mocked). See
  // provider-cloud/realKinds.ts for the per-kind origin carve-out.
  providerCloudRealKinds: (): string[] =>
    (process.env.PROVIDER_CLOUD_REAL_KINDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Workspace IDs that hit REAL providers even under MOCK_PROVIDER_CLOUD — a per-
  // WORKSPACE carve-out (vs the per-KIND providerCloudRealKinds): one workspace where
  // you connect your real account + try it for real, while every other workspace in
  // the same process stays mocked. Empty ⇒ all-mocked (byte-identical to today). See
  // provider-cloud/egressContext.ts.
  providerCloudRealWorkspaces: (): string[] =>
    (process.env.PROVIDER_CLOUD_REAL_WORKSPACES || '').split(',').map((s) => s.trim()).filter(Boolean),
};

// Data-driven env lookup — connector-oauth client id/secret env var NAMES come
// from connector config at runtime (e.g. process.env[connector.oauth.clientIdEnv]),
// so they can't be statically centralized. The one sanctioned dynamic accessor;
// keeps the read inside this module per §5.
export const dynamicEnv = (key: string): string | undefined => process.env[key];
