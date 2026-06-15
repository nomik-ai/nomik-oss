// Shared platform types — the response envelope, JWT claims, DB config + error codes.
// Pure types only; no business/domain types of any single service.

import type { Request } from 'express';

// ── Auth ────────────────────────────────────────────────────────────────────

// Mirrors the access token accounts-api mints (see JwtTokenService): the signed
// payload plus the standard JWT claims. `sessionId` is also carried as `jti`.
//
// WS6 Phase 2: agent tokens use a distinct shape carrying `principalType='agent'`
// + `principalId` + `workspaceId` (no userId/email — agents have no user_id).
// Human tokens default to `principalType='human'` (omitting the field stays
// back-compatible with every issued token).
export interface JwtClaims {
  // Human tokens: required. Agent tokens: omitted.
  userId?: string;
  email?: string;
  // Common.
  displayName: string;
  isEmailVerified?: boolean;
  isActive: boolean;
  sessionId?: string;
  // Discriminator. Absent or 'human' → human path; 'agent' → agent path.
  principalType?: 'human' | 'agent';
  // Agent tokens only: the identity.principals row id for type='agent'.
  principalId?: string;
  // Agent tokens only: the workspace this token authorizes for. The
  // requireRole middleware checks the route's resolved workspaceId matches.
  workspaceId?: string;
  // Agent tokens only: the explicit capability set the agent can invoke
  // (subset of PRIMITIVES ids). requireRole propagates this onto
  // req.principal.capabilities so `can(principal, 'primitive', ctx)` returns
  // true ONLY for primitives in the set. See IDENTITY-UNIFICATION.md §4 P-D
  // + D-IDU-5.
  capabilities?: readonly string[];
  // Agent tokens only: the agent's STABLE `agents.agents.id` UUID. Distinct
  // from principalId (identity-row UUID) and displayName (legacy ambiguous
  // field). Added 2026-05-31 to fix the assertSelf bug — see TOOL-ECONOMICS
  // §15 + memory project-tool-economics-shipped. Optional for back-compat;
  // mintAgentJwt threads it when callers pass it.
  agentId?: string;
  iss: string;
  aud: string;
  exp: number;
}

// Request decorated by createAuthMiddleware. `tokenData` is kept for controllers
// that read the fuller payload (auth/workspace); `user` is the common human
// shape; `agent` is the parallel field set when the token is an agent token.
// Only ONE of `user`/`agent` is ever set per request.
export interface AuthedRequest extends Request {
  user?: {
    id: string;
    email: string;
    displayName: string;
    sessionId?: string;
  };
  agent?: {
    principalId: string;
    displayName: string;
    workspaceId: string;
    sessionId?: string;
    /** Capabilities (PRIMITIVES ids) the agent can invoke. Empty array is the
     *  safe default — positive `can()` checks fail until a real capability set
     *  is minted into the JWT. See IDENTITY-UNIFICATION.md §4 P-D. */
    capabilities?: readonly string[];
    /** TOOL-ECONOMICS — stable agent.id UUID. Distinct from principalId. Use
     *  this in assertSelf-style middlewares that need to match the URL :agentId
     *  param. Optional for back-compat (legacy tokens omit it; consumers fall
     *  back to displayName). See packages/platform/src/auth/mint.ts. */
    agentId?: string;
  };
  tokenData?: {
    userId: string;
    email: string;
    displayName: string;
    isEmailVerified: boolean;
    isActive: boolean;
    sessionId?: string;
  };
}

// ── HTTP response envelope (RFC 9457 problem details + success) ───────────────

export interface ApiErrorMetadata {
  readonly timestamp: string;
  readonly requestId: string;
  readonly service: string;
  readonly traceId?: string;
  readonly path?: string;
  readonly method?: string;
}

export interface ValidationError {
  readonly field: string;
  readonly message: string;
  readonly code?: string;
  readonly value?: any;
}

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly instance: string;
  // Machine-readable identifier. RFC 9457 `type` is a URI; `code` is the
  // stable snake_case identifier from packages/platform/src/http/ErrorCodes.
  // Consumers (MCP dispatcher, UI, retries) parse this rather than scraping
  // the URI. See docs/specs/IDENTITY-UNIFICATION.md §1.5.
  readonly code?: string;
  readonly timestamp?: string;
  readonly requestId?: string;
  readonly service?: string;
  readonly traceId?: string;
  readonly errors?: ValidationError[];
}

export interface ApiError {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
  readonly details?: ValidationError[];
  readonly metadata: ApiErrorMetadata;
}

export interface ApiSuccessResponse<T = any> {
  readonly success: true;
  readonly data: T;
  readonly metadata: {
    readonly timestamp: string;
    readonly requestId: string;
    readonly service: string;
    readonly pagination?: {
      readonly page: number;
      readonly limit: number;
      readonly total: number;
      readonly hasNext: boolean;
      readonly hasPrev: boolean;
    };
  };
}

export interface ProblemDetailsResponse extends ProblemDetails {}

export interface ApiErrorResponse {
  readonly success: false;
  readonly error: ApiError;
}

export type ApiResponseEnvelope<T = any> = ApiSuccessResponse<T> | ApiErrorResponse;

export const ERROR_CODES = {
  AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  TOKEN_INVALID: 'TOKEN_INVALID',
  INSUFFICIENT_PERMISSIONS: 'INSUFFICIENT_PERMISSIONS',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_INPUT: 'INVALID_INPUT',
  MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD',
  RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  RESOURCE_ALREADY_EXISTS: 'RESOURCE_ALREADY_EXISTS',
  RESOURCE_CONFLICT: 'RESOURCE_CONFLICT',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  USER_ALREADY_EXISTS: 'USER_ALREADY_EXISTS',
  EMAIL_ALREADY_EXISTS: 'EMAIL_ALREADY_EXISTS',
  INVALID_PASSWORD: 'INVALID_PASSWORD',
  WORKSPACE_NOT_FOUND: 'WORKSPACE_NOT_FOUND',
  WORKSPACE_ACCESS_DENIED: 'WORKSPACE_ACCESS_DENIED',
  WORKSPACE_LIMIT_EXCEEDED: 'WORKSPACE_LIMIT_EXCEEDED',
  INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',
  DATABASE_ERROR: 'DATABASE_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS'
} as const;

export type ErrorCode = string;

// ── Database ──────────────────────────────────────────────────────────────────

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  // Accept both spellings — services historically used `username`, pg wants `user`.
  username?: string;
  user?: string;
  password: string;
  ssl?: boolean;
  maxConnections?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  url?: string;
  // Schema search_path for this connection (WS-ISO consolidation): with all
  // domains in one DB, each service points at its own schema (e.g. 'agent',
  // 'sandbox') so existing unqualified table SQL resolves there. Applied as the
  // libpq `-c search_path=<searchPath>,public` connection option.
  searchPath?: string;
  // D50: set true on a service's PRIMARY (request-path) pool so connect() asserts the
  // role is NOT superuser / NOT BYPASSRLS — otherwise FORCE RLS is inert and tenant
  // isolation silently fails. Warns by default; throws (refuses boot) when the env
  // DB_ENFORCE_LEAST_PRIVILEGE=1 is set. Leave UNSET on superuser/migration/seed and
  // cross-tenant reader pools (those are intentionally privileged).
  assertLeastPrivilege?: boolean;
}

// Stable application-level error codes mapped from PostgreSQL SQLSTATE codes.
// The workspaces 409 path and future gates depend on DUPLICATE_KEY_ERROR.
export type DbErrorCode =
  | 'DUPLICATE_KEY_ERROR'
  | 'FOREIGN_KEY_VIOLATION'
  | 'NOT_NULL_VIOLATION'
  | 'CHECK_VIOLATION'
  | 'UNDEFINED_COLUMN'
  | 'UNDEFINED_TABLE'
  | 'SYNTAX_ERROR'
  | 'CONNECTION_FAILURE'
  | 'ADMIN_SHUTDOWN'
  | 'TOO_MANY_CONNECTIONS'
  | 'DATABASE_ERROR';
