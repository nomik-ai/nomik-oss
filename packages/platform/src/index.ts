// @nomik/platform — shared infra for the Nomik / AgentWorkspace services.
// Pure infra: auth verify/middleware, DB connection, response builder, migration
// runner, and shared types. No business logic, no per-service domain types.

export { verifyJwt, createAuthMiddleware } from './auth';
export type { VerifyJwtOptions, AuthMiddlewareOptions } from './auth';
// BFF (topology B2) — shared session-cookie names + parser. accounts-api sets,
// every service + the WS upgrade read. See docs/specs/SESSION-MANAGEMENT.md §6.0.
export { ACCESS_COOKIE, REFRESH_COOKIE, REFRESH_COOKIE_PATH, parseCookie } from './auth/cookies';
export { JwksKeySet } from './auth/jwks';
export type { JwksKeySetOptions } from './auth/jwks';
// WS6 Phase 2 — agent JWT mint helper (runtime-api uses at session-create).
export { mintAgentJwt, loadActiveSigningKey } from './auth/mint';
export type { MintAgentJwtOptions, ActiveSigningKey } from './auth/mint';
// WS-CONNECTORS-LLM Phase 5b — WIF assertion JWT (runtime-api uses for
// jwt-bearer exchanges to provider OAuth token endpoints).
export { mintWifAssertion } from './auth/wifMint';
export type { MintWifAssertionOptions } from './auth/wifMint';

export { Database } from './db/Database';
export type { QueryResult } from './db/Database';

// Connection-pool tuning (env-driven, zod-validated, fail-fast). PG pool reads
// this internally; NATS/Redis pools consume the getters. See
// docs/specs/CONNECTION-POOLING.md.
export { loadPoolConfig, getPgPoolConfig, getRedisPoolConfig, getNatsPoolConfig, natsConnectionDefaults, redisRetryStrategy, redisReconnectOnError } from './config/poolConfig';
export type { PoolConfig, PgPoolConfig, RedisPoolConfig, NatsPoolConfig } from './config/poolConfig';

// Tier discriminator (APP_ENV) + fail-fast boot env validation.
// See docs/specs/PROVISIONING-LIFECYCLE.md §2.
export { resolveAppEnv, checkServiceEnv, assertServiceEnv } from './config/serviceEnv';
export type { AppEnv, ServiceEnvVar, ServiceEnvSpec, ServiceEnvResult } from './config/serviceEnv';

// Committed per-env config loader (non-secret config in YAML; secrets stay in
// `.env` via ${VAR}). One zod schema per service, fail-fast at boot.
// See docs/specs/CONFIG-SYSTEM.md.
export { loadServiceConfig, findConfigDir, deepMerge, interpolate, __resetConfigCache } from './config/loadConfig';
export type { LoadServiceConfigOptions } from './config/loadConfig';
export {
  zPort,
  zNonEmpty,
  zUrl,
  zBool,
  zStringArray,
  databaseSchema,
  redisSchema,
  sentrySchema,
  jwtSchema,
} from './config/fragments';
export type { DatabaseConfig, RedisConfig, SentryConfig, JwtConfig } from './config/fragments';

// Open-core edition flag + the cloud-only endpoint gate (docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md §5).
export { edition, isOssEdition, isCloudEdition } from './config/edition';
export type { Edition } from './config/edition';
export { assertCloudOnly } from './http/assertCloudOnly';
// Open-core seam loader — runtime-loads an ee/ module under EDITION=cloud, no-op in OSS.
export { loadEeModule } from './config/loadEeModule';

// Shared SOTA Redis client factory — every site that opened ioredis directly
// migrates to this. Infinite reconnect, jittered exponential backoff, half-open
// detection, ready-check, READONLY-aware reconnect, lifecycle instrumentation,
// process-wide registry for clean SIGTERM drain. See createRedisClient.ts.
export { createRedisClient, getRedisClientStats, closeAllRedisClients, closeRedisClient } from './redis/createRedisClient';
export type { RedisPurpose, RedisClientSnapshot, RedisEventRecord, CreateRedisClientOptions } from './redis/createRedisClient';

// Process-wide concurrency bound on NATS connect() — prevents one runtime-api
// host from issuing 10k handshakes/sec at a recovering broker. See
// messaging/ReconnectGate.ts.
export { acquireNatsConnectSlot, natsConnectGateStats } from './messaging/ReconnectGate';
export type { ReleaseToken } from './messaging/ReconnectGate';

// NATS dead-letter queue: typed error classes for handler classification +
// `publishToDlq` helper + `ensureDlqStream` provisioning. Closes the poison-loop
// gap on durable consumers that previously relied on NATS defaults
// (unlimited max_deliver).
export { RetryableError, PoisonError, publishToDlq, ensureDlqStream } from './messaging/dlq';
export type { DlqPublishOptions } from './messaging/dlq';
export { dbContext } from './db/requestContext';
export type { DbRequestContext } from './db/requestContext';
export { withSuperuserClient } from './db/superuser';

export { MigrationRunner, IRREVERSIBLE } from './migrations/MigrationRunner';
// D-PROV-3 — one shared migration entrypoint for every service (+ explicit rollback).
export { runServiceMigrations, runServiceRollback } from './migrations/runService';
export type { ServiceMigrationOpts } from './migrations/runService';

export {
  generateOperator,
  generateOperatorWithSystem,
  generateAccount,
  generateUser,
  workspaceScopedUserPermissions,
  agentPrincipalScopedUserPermissions,
  systemClaimsUserPermissions,
  encodeDeleteRequest,
  inspectCreds,
  publicKeyFromSeed
} from './nats-accounts';
export type { NatsIdentity, NatsUserCreds, NatsAccountLimitsInput } from './nats-accounts';
export { getTierLimits } from './nats-accounts/limits';
export type { PlanTier, NatsAccountLimits } from './nats-accounts/limits';

export {
  TENANT_ROOT,
  AGENTS_INFIX,
  subj,
  subjAnyWs,
  subjAnyWsBare,
  subjAllForWs,
  parseSubject,
  dmSubject,
  inboxSubject,
  channelSubject,
  threadSubject,
  activitySubject,
  kvKey,
  kvPrefix,
  parseKvKey,
  isAliveKvEntry
} from './subjects';
export type { AgentSubjectType } from './subjects';

export { ApiResponse } from './http/ApiResponse';
export { requireUuidParam, isUuid, UUID_RE } from './http/requireUuidParam';
export { ERROR_CODES as IDENTITY_ERROR_CODES, ALL_ERROR_CODES, isErrorCode } from './http/ErrorCodes';
export type { ErrorCode as IdentityErrorCode } from './http/ErrorCodes';

// Shared service-lifecycle contract — port-first graceful shutdown for every
// *-api. Replaces 4 divergent hand-rolled SIGTERM handlers. See
// docs/specs/SERVICE-LIFECYCLE.md.
export { installGracefulShutdown, createGracefulShutdown } from './http/gracefulShutdown';
export type { GracefulShutdownOptions, ShutdownLogger } from './http/gracefulShutdown';

// Shared trust-proxy contract — every *-api sits behind Traefik on the
// Docker bridge; without this, req.ip resolves to the bridge address and
// per-IP rate limits bucket every user globally. Explicit CIDR (loopback +
// 172.16/12) instead of `true` so a forged XFF from outside the bridge
// can't spoof req.ip. See AUDIT-2026-05-29.md §6.2.
export { mountTrustProxy, TRUSTED_PROXIES } from './http/trustProxy';

// Shared /health/db endpoint — pool stats for external monitoring (P5.2
// Grafana later). Unauthenticated; counts only, no creds/host exposed.
export { mountDbHealth } from './http/dbHealth';
export type { DbHealthOptions } from './http/dbHealth';

// Shared /health/redis · /health/nats · /metrics/pool — SOTA observability
// surfaces over the connection-pool layers. /health/redis + /health/nats give
// human operators a quick posture read; /metrics/pool is Prometheus text
// exposition for scrape. All unauthenticated, same as /health/db.
export { mountRedisHealth } from './http/redisHealth';
export type { RedisHealthOptions } from './http/redisHealth';
export { mountNatsHealth } from './http/natsHealth';
export type { NatsHealthOptions, NatsPoolSnapshot } from './http/natsHealth';
export { mountPoolMetrics } from './http/poolMetrics';
export type { PoolMetricsOptions } from './http/poolMetrics';

// Shared canonical /health — minimal {status,service,checks} body, no
// version/timestamp/uptime/architecture leak. See SERVICE-ARCHITECTURE-CANONICAL.md §10.
export { buildHealth, mountHealth } from './http/health';
export type { HealthBody, HealthStatus, HealthOptions } from './http/health';

// Shared Zod request-validation middleware — 422 RFC-9457 on failure, parsed
// value stashed on req.valid[target]. See SERVICE-ARCHITECTURE-CANONICAL.md §9.
export { validate } from './http/validate';
export type { ValidateTarget } from './http/validate';

export { encryptSecret, decryptSecret, decryptSecretMulti } from './vault';

export { rateLimit, InMemoryRateLimitStore, RedisRateLimitStore, setDefaultRateLimitStore } from './rate-limit';
export type { RateLimitOptions, RateLimitStore, RateLimitHit, RateLimitBy } from './rate-limit';

// Generic OAuth state — HMAC-signed envelope + Redis single-use nonce.
// Used by services/workspaces-api (connector OAuth) and services/accounts-api
// (SSO sign-in) with distinct secrets per consumer. Single-use enforcement is
// opt-in via reserveNonce/consumeNonce. See packages/platform/src/oauth/state.ts.
export {
  mintState,
  verifyState,
  reserveNonce,
  consumeNonce,
  loadOAuthSecret,
  __resetNonceClient,
} from './oauth/state';
export type { SignedState } from './oauth/state';
// Staged OAuth scope — narrowest-first grant + escalation predicate (CONTEXT-GENESIS §7.1).
export {
  scopesForStage,
  isStageKnown,
  missingScopes,
  needsEscalation,
} from './oauth/stagedScope';
export type { ScopeStageLadder } from './oauth/stagedScope';

// WS11 §2.2 — per-token revocation denylist (Redis-backed, fail-CLOSED).
// Every service's createAuthMiddleware consults this automatically; logout
// writes the jti via `revokeToken`. See packages/platform/src/denylist/.
export {
  revokeToken,
  isRevoked,
  closeDenylist,
  DEFAULT_TTL_SECONDS as DEFAULT_DENYLIST_TTL_SECONDS
} from './denylist';

// WS11 §2.3 — service-to-service JWT (aud=agentworkspace-services). Distinct
// from the user-JWT path: each calling service identifies itself via `sub`,
// the receiver pins the allowed `sub` per route. Replaces the previous
// user-JWT-forwarding pattern in RuntimeApiClient + Ws3CapClient.
export {
  mintServiceToken,
  verifyServiceToken,
  requireServiceAuth,
  createUserOrServiceAuthMiddleware,
  createS2sFetch,
  SERVICE_AUDIENCE,
  SERVICE_ISSUER,
  DEFAULT_SERVICE_TOKEN_TTL
} from './auth-s2s';
export type {
  MintServiceTokenOptions,
  VerifyServiceTokenOptions,
  VerifiedServicePrincipal,
  ServicePrincipal,
  ServiceAuthedRequest,
  DualAuthOptions,
  S2sFetch,
  S2sFetchFactoryOptions,
  S2sCallOptions
} from './auth-s2s';

// SECURITY — inbox-authority signature (anti-impersonation for the agent inbox wire). The SIGN side
// of the unforgeable-privilege contract: producers of a privileged inbox envelope (`from: system.*`
// / operator / `wakeAuthorized` / typed approval/user_answer) mint a bound-claim s2s JWT the
// in-sandbox worker verifies (verify side ships dependency-free in agent-runtime/shared).
export {
  signInboxAuthority,
  trySignInboxAuthority,
  buildInboxAuthorityClaims,
  INBOX_AUTHORITY_TTL,
  INBOX_AUTHORITY_CLAIM
} from './auth-s2s/inboxAuthority';
export type { InboxAuthorityClaimInput } from './auth-s2s/inboxAuthority';

export { getKillswitch, requireWorkspaceActive, invalidateKillswitchCache, bindKillswitchInvalidateListener } from './killswitch';
export type { KillswitchInfo } from './killswitch';

export { TIERS, getEffectiveQuota, requireQuota, loadQuota, invalidateQuotaCache, __resetQuotaCache, setEntitlementProvider } from './quotas';
export type { TierName, TierQuotas, QuotaDimension, QuotaCountFn, RequireQuotaOptions } from './quotas';
// Seam A — quota tier authority (open-core). UnlimitedEntitlementProvider is the OSS default.
export { UnlimitedEntitlementProvider } from './entitlements/UnlimitedEntitlementProvider';
export { wireEntitlementProvider } from './entitlements/wireEntitlementProvider';
export type { EntitlementProvider, ResolvedEntitlement, ResolvedTier } from './entitlements/EntitlementProvider';

// WS7 §2.2 — capability projection helpers re-exported here so consumers
// can import from the root without needing the `/capabilities` subpath
// (which only resolves under node16/nodenext/bundler moduleResolution).
export {
  listPrimitivesForSurface,
  listPrimitivesForActor,
  listCapabilitiesForActor,
  getPrimitiveMeta,
  // F5 — ContextGrant model + delegation attenuation
  attenuateGrant,
  isGrantEffective,
  grantWithin,
} from './capabilities';
// PrimitiveMeta is also exported via authz/ — pick this path for the WS7
// projection types (Surface/Actor/GateClass/PrimitiveId) only.
export type { Surface, Actor, GateClass, PrimitiveId } from './capabilities';
export type { ContextGrant, GrantDepth, GrantSensitivity, ActionCoupling, GrantScopeKind, AttenuateRequest } from './capabilities';

export {
  ROLE_RANK,
  PRIMITIVES,
  getHumanPrincipalByUserId,
  ensureHumanPrincipal,
  getMembership,
  invalidateMembershipCache,
  invalidatePrincipalCache,
  bindAuthzInvalidateListener,
  listWorkspaceOwners,
  setWorkspaceContext,
  resolveWorkspaceId,
  requireRole,
  withWorkspace,
  workspaceContext,
  principalContext,
  can,
  requireHuman,
  primitiveTag,
  getPrincipalDisplay
} from './authz';
export type {
  Role,
  Principal,
  Ctx,
  WorkspaceMember,
  AuthzRequest,
  PrimitiveMeta,
  RequireRoleOptions
} from './authz';

// Action Gate (ACTION-APPROVAL-GATE.md) — re-exported at the root so consumers
// can import without the `/gate` subpath (which only resolves under
// node16/nodenext/bundler moduleResolution). Same pattern as capabilities/events.
export {
  RISK_CATEGORIES,
  RiskCategorySchema,
  GATE_LEVELS,
  GateLevelSchema,
  RECORDED_GATE_LEVELS,
  RecordedGateLevelSchema,
  AUTONOMY_LEVELS,
  AutonomyPostureSchema,
  ACTION_KINDS,
  TypedActionSchema,
  APPROVAL_STATUSES,
  ApprovalStatusSchema,
  ApprovalAuditEntrySchema,
  ApprovalEvidenceSchema,
  ApprovalRecordSchema,
  // v0.2 — APPROVAL-FLOW-REDESIGN §4 additions
  APPROVAL_BACKENDS,
  ApprovalBackendSchema,
  ApprovalSchema,
  ApprovalCreateInputSchema,
  ApprovalTransitionEventSchema,
  DEFAULT_GATE_POLICY,
  ACTION_KIND_RISK,
  riskCategoryForActionKind,
  evaluateGate,
  approvalExpiry,
  DEFAULT_APPROVAL_TTL_MS,
  CONNECTOR_RISK,
  connectorRiskCategory,
  isPassthroughReadVerb,
  passthroughMethod,
  connectorRiskForCall,
  clampEgress,
  isSpecialCategory,
  specialCategoryBlocksAction,
  evaluateEgressCoupling,
} from './gate';
export type {
  RiskCategory,
  GateLevel,
  RecordedGateLevel,
  AutonomyLevel,
  AutonomyKey,
  AutonomyPosture,
  ActionKind,
  TypedAction,
  ApprovalStatus,
  ApprovalAuditEntry,
  ApprovalEvidence,
  ApprovalRecord,
  GateDecision,
  GateContext,
  GatePrincipal,
  EvaluateGateInput,
  // v0.2 additions
  ApprovalBackend,
  Approval,
  ApprovalCreateInput,
  ApprovalTransitionEvent,
} from './gate';
export type { EgressContext, EgressClamp, EgressSensitivity, EgressDecision } from './gate';

// APPROVAL-FLOW-REDESIGN v0.2 §4.3 D-AP-9 — one repository interface, two impls.
// KvApprovalRepository (runtime-api) + PgApprovalRepository (workspaces-api,
// extends today's ActionApprovalRepository) both satisfy this contract; callers
// don't switch by backend. HireApprovalDecorator wraps either.
export type { ApprovalRepository } from './messaging/ApprovalRepository';

export {
  sendEmail,
  sendTemplated,
  setEmailProvider,
  setSuppressionCheck,
  setIdempotencyStore,
  closeIdempotencyStore,
  renderTemplate,
  EmailSuppressedError,
  DevConsoleProvider,
  ResendProvider,
  CaptureProvider
} from './email';
export type {
  EmailMessage,
  EmailAttachment,
  SentEmail,
  EmailProvider,
  SuppressionCheck,
  IdempotencyStore,
  SendTemplatedOptions,
  TemplateName,
  TemplateMap,
  RenderedEmail,
  VerifyEmailProps,
  PasswordResetProps,
  WorkspaceInviteExistingProps,
  WorkspaceInviteTokenProps,
  OwnerPromotionProps
} from './email';

// AGENT-NATS-PROTOCOL §3 + CHANNEL-SYSTEM-MESSAGES — wire envelopes re-exported
// here so consumers can `parseChannelMessage(raw)` at the JetStream read boundary
// without the `/events` subpath (which only resolves under node16/nodenext/bundler
// moduleResolution). Same pattern as the `capabilities` re-export above.
export {
  parseChannelMessage,
  parseInboxMessage,
  parseControlMessage,
  parseActivityEvent,
  // next-UX P1 scoped messages — the ONE visibility predicate every read seam applies
  // (S2–S10, wiring/03-chat-messaging.md) + the audience wire schema.
  canViewMessage,
  clampAudience,
  MessageAudienceSchema,
} from './events/messaging';
export type {
  ChannelMessage as WireChannelMessage,
  ChatMessage as WireChatMessage,
  SystemMessage as WireSystemMessage,
  SystemEvent as WireSystemEvent,
  InboxMessage as WireInboxMessage,
  MessageAudience,
} from './events/messaging';

export { PostgresSuppressionList } from './email/suppression';
export type { SuppressionReason, BounceType, SuppressionRecord } from './email/suppression';

export { verifySvixSignature, SvixVerificationError } from './email/svix';
export type { SvixVerifyInput } from './email/svix';

export { RedisIdempotencyStore } from './email/idempotency';

export { validateContextPrefs } from './context-prefs';
export type {
  ContextPrefs,
  DetailLevel,
  ContextAltitude,
  ContextModality,
  AutonomyDial,
  DayOfWeek,
  QuietHours,
  FocusWindow,
  ValidationError as ContextPrefsValidationError,
  ValidationResult as ContextPrefsValidationResult
} from './context-prefs';

// LOCALIZATION-CURRENCY-DATE.md — personal locale preference (locale + timezone + working
// currency). Shared shape + zero-dep Intl validator; accounts-api stores it on
// identity.principals.locale_prefs. Format-only, no FX.
export { validateLocalePrefs } from './locale-prefs';
export type {
  LocalePrefs,
  ValidationError as LocalePrefsValidationError,
  ValidationResult as LocalePrefsValidationResult
} from './locale-prefs';

// NEXT-4B observability — shared structured logger + per-request context
// middleware. Services import `createLogger({ service })` once at boot;
// sub-systems take the Logger as a constructor dep.
export { createLogger, withLogContext, getCurrentLogContext, requestLogContext, requestLogger, redactBody, silentLogger, initSentry, withNatsTrace, currentTraceHeaders, jsPublishWithTrace, setupExpressErrorHandler, captureException, captureMessage, PostgresRequestLogStore, createLoopDeathHandler } from './observability';
export type { Logger, LogContext, CreateLoggerOptions, RequestLogContextOptions, RequestLoggerOptions, RequestLogStore, RequestLogRow, InitSentryOptions } from './observability';

export * from './types';
