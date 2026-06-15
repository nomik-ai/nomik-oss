// Tenancy & authorization — the WS-ISO foundation (D6/D7/D8).
//
// One principal model for humans AND agents, multi-owner membership, and the
// per-request workspace context that drives Row-Level Security. This module is
// pure infra: it owns the *shape* of the model and the enforcement primitives
// (`requireRole`, `withWorkspace`, `can`) that every *-api consumes. Schema +
// backfill live in the service migrations; RLS policies + GUC wiring activate
// in the consolidation PR.

import type { PoolClient } from 'pg';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { LRUCache } from 'lru-cache';
import type { Database } from '../db/Database';
import type { AuthedRequest } from '../types';
import { ApiResponse } from '../http/ApiResponse';
import { dbContext } from '../db/requestContext';

// In-process LRU caches for the two membership reads that hit every authed
// request — `getHumanPrincipalByUserId` (user→principal mapping, immutable
// per user) and `getMembership` (role per workspace+principal, changes on
// admin action). Each request through `requireRole` paid 1-2 PG round-trips
// for these; with workspace-web polling ~10 endpoints across multiple tabs,
// that's 5-20 wasted PG SELECTs/sec/tab. Cache trade-off: role mutations have
// up to 60s lag in same-process verifiers; cross-process logout / role-change
// already had eventual propagation, so this just bounds the local window.
// Positive cache only — null/forbidden is NOT cached (denial must propagate
// immediately if a row gets created later).
const PRINCIPAL_CACHE_TTL_MS = 5 * 60_000;
const MEMBERSHIP_CACHE_TTL_MS = 60_000;
const principalByUserCache = new LRUCache<string, Extract<Principal, { type: 'human' }>>({
  max: 10_000,
  ttl: PRINCIPAL_CACHE_TTL_MS,
});
const membershipCache = new LRUCache<string, WorkspaceMember>({
  max: 20_000,
  ttl: MEMBERSHIP_CACHE_TTL_MS,
});
// Lowercased — UUID headers can arrive mixed-case from clients but PG normalizes
// `::uuid` to lowercase canonical. Without normalization, the same row gets two
// LRU slots (waste, not correctness — PG resolves both correctly).
const membershipKey = (workspaceId: string, principalId: string): string =>
  `${workspaceId.toLowerCase()}:${principalId.toLowerCase()}`;

/** Drop cached membership/principal entries. Wire to NATS member-mutation
 *  events when an out-of-band invalidation source exists; callers that mutate
 *  membership in-process should call this to avoid the 60s lag. */
export function invalidateMembershipCache(workspaceId: string, principalId: string): void {
  membershipCache.delete(membershipKey(workspaceId, principalId));
}
export function invalidatePrincipalCache(userId: string): void {
  principalByUserCache.delete(userId);
}
/** Test-only — drop everything. */
export function __resetAuthzCaches(): void {
  principalByUserCache.clear();
  membershipCache.clear();
}

/**
 * Wire fleet-wide authz cache invalidation. Each *-api process calls this once
 * at boot. The Database's PG LISTEN client receives `authz_invalidate` payloads
 * (published via `db.notifyAuthzInvalidate` from any mutation site, in any
 * process) and we translate them into the matching local LRU invalidation —
 * so a workspaces-api `changeRole` propagates to agents-api/runtime-api/
 * accounts-api caches in PG-NOTIFY latency (typically <10ms) instead of TTL
 * (60s). Idempotent: calling more than once is a no-op (the underlying LISTEN
 * client de-dupes).
 */
export async function bindAuthzInvalidateListener(db: {
  subscribeAuthzInvalidate(cb: (kind: string, payload: any) => void): Promise<void>;
}): Promise<void> {
  await db.subscribeAuthzInvalidate((kind, payload) => {
    if (kind === 'membership' && typeof payload?.workspaceId === 'string' && typeof payload?.principalId === 'string') {
      invalidateMembershipCache(payload.workspaceId, payload.principalId);
      return;
    }
    if (kind === 'principal' && typeof payload?.userId === 'string') {
      invalidatePrincipalCache(payload.userId);
      return;
    }
    // Unrecognized kind — silently drop (forward-compat).
  });
}

// ── Model ─────────────────────────────────────────────────────────────────────

// Multi-owner membership roles (D7). Ordered: owner ⊇ admin ⊇ member.
export type Role = 'owner' | 'admin' | 'member';
export const ROLE_RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };

// Unified principal (D8). A human is GLOBAL (no fixed workspace — its active
// workspace is resolved per request from membership, D10); an agent is scoped to
// one workspace and carries an explicit capability subset (its MCP toolset).
// Agent's `agentId` + `capabilities` are optional because the WS6-Phase-2 agent
// JWT carries only `{principalId, workspaceId}` — the deeper agent.capabilities
// gate (can(...)) returns false for agents without an explicit capability list,
// which is the safe default; routes can opt into agent access via requireRole's
// workspace_members.role check, but can(...) stays restrictive until the JWT
// minter wires the agent's actual toolset (WS7 capability projection).
export type Principal =
  | { id: string; type: 'human'; userId: string }
  | { id: string; type: 'agent'; workspaceId: string; agentId?: string; capabilities?: string[] };

// The ACTIVE workspace for a request (the tenant/isolation boundary).
export interface Ctx {
  workspaceId: string;
}

export interface WorkspaceMember {
  workspaceId: string;
  principalId: string;
  role: Role;
}

// Request decorated by requireRole/withWorkspace once tenancy is resolved.
export interface AuthzRequest extends AuthedRequest {
  principal?: Principal;
  ctx?: Ctx;
  membership?: WorkspaceMember;
}

// ── Parity contract (PRODUCT-ACTION-PRIMITIVES.md) ──────────────────────────────
// The primitive catalog now lives in `@nomik/platform/capabilities` (R2.Q1, single
// source of truth for *-api + mcp-agent-server + WS7 Oracle tools + UI). authz/
// imports PRIMITIVES + PrimitiveMeta from there — no duplicate registry.
import { PRIMITIVES, type PrimitiveMeta, getPrimitiveMeta } from '../capabilities';
export { PRIMITIVES, getPrimitiveMeta };
export type { PrimitiveMeta };

// ── Membership reads (fully-qualified; search_path independent) ─────────────────

// Delegates to `identity.get_human_principal_by_user_id` (mig 149) — a SECURITY
// DEFINER PG function. Required because mig 146 ENABLE'd RLS on
// identity.principals and the principals_select policy filters by
// `id = current_principal` — a chicken-and-egg for the bootstrap lookup that's
// trying to LEARN the principal id (current_principal is not set yet; setting
// it requires the very id this query returns). As app role (NOBYPASSRLS
// post-D50) a plain SELECT would return 0 rows → requireRole → 403.
// DEFINER context bypasses RLS via the function's superuser owner.
export async function getHumanPrincipalByUserId(
  db: Database,
  userId: string
): Promise<Extract<Principal, { type: 'human' }> | null> {
  const cached = principalByUserCache.get(userId);
  if (cached) return cached;
  const r = await db.query<{ id: string | null }>(
    `SELECT identity.get_human_principal_by_user_id($1) AS id`,
    [userId]
  );
  const id = r.rows[0]?.id;
  if (!id) return null;
  const principal: Extract<Principal, { type: 'human' }> = { id, type: 'human', userId };
  principalByUserCache.set(userId, principal);
  return principal;
}

// Resolve a user's human principal, creating it if absent (idempotent). Every
// human IS a principal (D8); this is the one chokepoint that guarantees the
// invariant regardless of how the user was created (registration, seed, backfill).
//
// Delegates to `identity.ensure_human_principal` (mig 148) — a SECURITY DEFINER
// PG function. Required because mig 146 ENABLE'd RLS on identity.principals and
// the upsert's ON CONFLICT DO UPDATE clause would otherwise hit principals_update
// USING (id = current_principal) at the exact chokepoint where current_principal
// is not yet bound (this is the function that establishes it). DEFINER context
// bypasses RLS via the function's superuser owner.
export async function ensureHumanPrincipal(
  db: Database,
  userId: string
): Promise<Extract<Principal, { type: 'human' }> | null> {
  const r = await db.query<{ id: string }>(
    `SELECT identity.ensure_human_principal($1) AS id`,
    [userId]
  );
  const id = r.rows[0]?.id;
  return id ? { id, type: 'human', userId } : null;
}

// FIX-2 P0-1: `workspace_members` is now FORCE'd RLS (migration 090) so the auth-
// infra calls below — which run BEFORE `workspaceContext` has a chance to bind
// the GUCs — would otherwise return zero rows. Each query inlines the required
// GUC bind via `set_config(..., true)` (transaction-local; a single statement
// IS its own implicit transaction) so the FOR-SELECT policy's principal-branch
// matches the row we're explicitly looking up. The SECURITY DEFINER alternative
// (used for nats_account_*_by_workspace) would also work but adds a function
// surface for every read; the in-statement bind keeps the platform code-only.
export async function getMembership(
  db: Database,
  workspaceId: string,
  principalId: string
): Promise<WorkspaceMember | null> {
  const key = membershipKey(workspaceId, principalId);
  const cached = membershipCache.get(key);
  if (cached) return cached;
  const r = await db.query<{ role: Role }>(
    `SELECT m.role
       FROM (SELECT
               set_config('app.current_workspace', $1::text, true),
               set_config('app.current_principal', $2::text, true)) _
       JOIN workspace.workspace_members m
         ON m.workspace_id = $1::uuid AND m.principal_id = $2::uuid
      LIMIT 1`,
    [workspaceId, principalId]
  );
  const row = r.rows[0];
  if (!row) return null;
  const member: WorkspaceMember = { workspaceId, principalId, role: row.role };
  membershipCache.set(key, member);
  return member;
}

// Owner principal ids for a workspace — the "remove last owner is blocked" floor
// (D7) checks this before a membership delete. Same in-statement GUC bind as
// getMembership; `app.current_workspace` alone is enough — the SELECT policy's
// first branch matches all members of the active workspace.
export async function listWorkspaceOwners(db: Database, workspaceId: string): Promise<string[]> {
  const r = await db.query<{ principal_id: string }>(
    `SELECT m.principal_id
       FROM (SELECT set_config('app.current_workspace', $1::text, true)) _
       JOIN workspace.workspace_members m
         ON m.workspace_id = $1::uuid AND m.role = 'owner'`,
    [workspaceId]
  );
  return r.rows.map((x) => x.principal_id);
}

// ── RLS context ─────────────────────────────────────────────────────────────────
// Bind a checked-out connection to the active workspace so per-schema RLS policies
// (keyed off `current_setting('app.current_workspace')`) filter every query on it.
// `set_config(..., false)` ties the GUC to the session/connection (not the txn),
// so it must run on the SAME client the request's repositories use, then be reset
// on release. SET cannot bind params; set_config can.
export async function setWorkspaceContext(
  client: PoolClient,
  workspaceId: string,
  principalId?: string
): Promise<void> {
  // R10 — single round-trip (paired with Database.acquireScopedClient batching). Each
  // SELECT was a separate protocol round-trip — at localhost ~0.3-0.5ms × 2 = ~1ms tax
  // per request. The SELECT-list is evaluated left-to-right so both GUCs are set in one
  // exchange. When principalId is absent we pass '' (no-op identical to skip).
  await client.query(
    `SELECT set_config('app.current_workspace', $1, false), set_config('app.current_principal', $2, false)`,
    [workspaceId, principalId ?? ''],
  );
}

// ── Active-workspace resolution ─────────────────────────────────────────────────
// The runtime resolves the tenant from the token/header, never trusts a payload
// claim of identity. Order: explicit header → query → route param → body.
export function resolveWorkspaceId(req: Request): string | undefined {
  const header = req.header?.('x-workspace-id');
  if (typeof header === 'string' && header) return header;

  const q = (req.query as Record<string, unknown> | undefined)?.workspaceId;
  if (typeof q === 'string' && q) return q;

  const param = (req.params as Record<string, unknown> | undefined)?.workspaceId;
  if (typeof param === 'string' && param) return param;

  const body = (req.body as Record<string, unknown> | undefined)?.workspaceId;
  if (typeof body === 'string' && body) return body;

  return undefined;
}

// ── Enforcement middleware ──────────────────────────────────────────────────────

import { ERROR_CODES, type ErrorCode } from '../http/ErrorCodes';

function rejectAuth(res: Response, instance: string, code: ErrorCode = ERROR_CODES.AUTH_REQUIRED): void {
  res.setHeader('Content-Type', 'application/problem+json');
  res.status(401).json(ApiResponse.authenticationProblem(instance, undefined, code));
}

function rejectForbidden(res: Response, instance: string, detail: string, code: ErrorCode): void {
  res.setHeader('Content-Type', 'application/problem+json');
  res.status(403).json(ApiResponse.forbiddenProblem(detail, instance, undefined, code));
}

function rejectMissingWorkspace(res: Response, instance: string): void {
  res.setHeader('Content-Type', 'application/problem+json');
  res
    .status(400)
    .json(
      ApiResponse.problemDetails(
        'workspace-required',
        'Workspace Required',
        400,
        'A workspace context is required (X-Workspace-Id header, ?workspaceId, or body.workspaceId)',
        instance,
        { code: ERROR_CODES.WORKSPACE_REQUIRED }
      )
    );
}

export interface RequireRoleOptions {
  // When the workspace id is a route param (e.g. /workspaces/:id), name it here so
  // it's used as the active workspace instead of the header/query/body resolution.
  workspaceParam?: string;
}

// Gate a route on membership of the active workspace at >= minRole. Accepts
// either a human token (req.user, via auth.users → identity.principals lookup)
// or an agent token (req.agent, principal_id carried directly in the JWT, per
// WS6 Phase 2). Both converge on the same workspace_members.role check —
// agents are seeded as role='member' by agents-api migration 008, so
// requireRole('member') is the natural floor for in-container MCP→HTTP calls.
//
// Attaches `req.principal` + `req.ctx` + `req.membership` for downstream use.
export function requireRole(
  db: Database,
  minRole: Role = 'member',
  opts: RequireRoleOptions = {}
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const areq = req as AuthzRequest;
    const userId = areq.user?.id;
    const agent = areq.agent;
    if (!userId && !agent) {
      rejectAuth(res, req.path);
      return;
    }

    const paramWorkspaceId = opts.workspaceParam
      ? (req.params as Record<string, unknown> | undefined)?.[opts.workspaceParam]
      : undefined;
    const workspaceId =
      typeof paramWorkspaceId === 'string' && paramWorkspaceId
        ? paramWorkspaceId
        : resolveWorkspaceId(req);
    if (!workspaceId) {
      rejectMissingWorkspace(res, req.path);
      return;
    }

    // Agent token: the JWT pins the workspace at mint time. If the route
    // resolves a different workspaceId, reject — agents can't act outside
    // the workspace they were scoped to.
    if (agent && agent.workspaceId !== workspaceId) {
      rejectForbidden(
        res,
        req.path,
        `Agent token scoped to workspace ${agent.workspaceId}, not ${workspaceId}`,
        ERROR_CODES.WORKSPACE_MISMATCH,
      );
      return;
    }

    try {
      let principal: Principal | null;
      if (agent) {
        // Phase D — propagate the agent's capability set from the JWT onto
        // the principal so `can(principal, primitive, ctx)` answers
        // deterministically per-request. Empty capabilities → safe default
        // (positive can() checks all fail).
        principal = {
          id: agent.principalId,
          type: 'agent',
          workspaceId,
          ...(agent.agentId ? { agentId: agent.agentId } : {}),
          capabilities: agent.capabilities ? [...agent.capabilities] : [],
        };
      } else {
        principal = await getHumanPrincipalByUserId(db, userId!);
        if (!principal) {
          rejectForbidden(res, req.path, 'No principal for this user', ERROR_CODES.NOT_A_MEMBER);
          return;
        }
      }

      const membership = await getMembership(db, workspaceId, principal.id);
      if (!membership) {
        rejectForbidden(
          res,
          req.path,
          `Requires membership of workspace ${workspaceId}`,
          ERROR_CODES.NOT_A_MEMBER,
        );
        return;
      }
      if (ROLE_RANK[membership.role] < ROLE_RANK[minRole]) {
        rejectForbidden(
          res,
          req.path,
          `Requires ${minRole} of workspace ${workspaceId}`,
          ERROR_CODES.ROLE_INSUFFICIENT,
        );
        return;
      }

      areq.principal = principal;
      areq.ctx = { workspaceId };
      areq.membership = membership;
      next();
    } catch {
      rejectForbidden(res, req.path, 'Authorization check failed', ERROR_CODES.NOT_A_MEMBER);
    }
  };
}

// Resolve + authorize the active workspace from membership and attach req.ctx
// (no minimum role). Use on read paths that only need tenant scoping; pair with
// per-request RLS context wiring (setWorkspaceContext) once policies are live.
export function withWorkspace(db: Database): RequestHandler {
  return requireRole(db, 'member');
}

// ── Human-only opt-in (D-IDU-2) ───────────────────────────────────────────────
// Mount AFTER requireRole. 403s any request whose principal is an agent, with
// machine-readable code `agent_forbidden`. The route's mount stack is then the
// audit trail: a reviewer reading the route file sees `requireHuman()` and
// knows agents cannot invoke it. Controllers downstream can rely on the TS
// narrowing `req.principal.type === 'human'` as an invariant.
//
// Why a route-boundary middleware (not a controller-body check): the previous
// pattern (`if (!req.user) return 401`) was invisible to grep + reviews and
// rejected agents with a generic 401 instead of a structured 403. See
// docs/specs/IDENTITY-UNIFICATION.md §1.3 + D-IDU-2.
export function requireHuman(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const areq = req as AuthzRequest;
    const principal = areq.principal;
    if (!principal) {
      // Programmer error — requireRole must run first. Treat as auth failure
      // so the surface is consistent (never a 500), but the code distinguishes.
      rejectAuth(res, req.path);
      return;
    }
    if (principal.type === 'agent') {
      rejectForbidden(
        res,
        req.path,
        'This action is restricted to human operators and cannot be invoked by an agent',
        ERROR_CODES.AGENT_FORBIDDEN,
      );
      return;
    }
    next();
  };
}

// ── Declarative primitive↔route link (D-IDU-9) ────────────────────────────────
// Statically scannable marker — RUNTIME no-op. Mount on routes that enforce a
// humanOnly primitive so the `test:human-only-enforcement` CI gate can prove
// every PRIMITIVES[k].humanOnly === true has either requireHuman() at the
// route OR a controller-body can() call against the same primitive id.
//
// The middleware does nothing at runtime — its purpose is to be visible in the
// AST scan. Keep the literal string argument (no concatenation) so the scanner
// can extract it reliably. See docs/specs/IDENTITY-UNIFICATION.md §C.4.
export function primitiveTag(_primitive: string): RequestHandler {
  return (_req: Request, _res: Response, next: NextFunction): void => {
    next();
  };
}

// Audit-identity helper. Returns the principal's id + display name + type for
// use in audit log entries (e.g. `requestedBy.displayName` on start_agent).
// Email is returned ONLY for humans (agents have no email) — controllers that
// need a human email (Stripe customer seed, invite email-match) read it from
// here so they never touch the auth-layer's req.user directly. requireRole
// MUST have run first.
export function getPrincipalDisplay(req: Request): {
  id: string;
  displayName: string;
  email?: string;
  type: 'human' | 'agent';
} {
  const areq = req as AuthzRequest;
  const principal = areq.principal;
  if (!principal) {
    throw new Error(
      'getPrincipalDisplay called without requireRole — route is missing the requireRole middleware in its mount stack',
    );
  }
  if (principal.type === 'human') {
    return {
      id: principal.id,
      displayName: areq.user?.displayName ?? '',
      email: areq.user?.email,
      type: 'human',
    };
  }
  return { id: principal.id, displayName: areq.agent?.displayName ?? '', type: 'agent' };
}

// Bind the request to a workspace+principal RLS context so the controller's
// repository queries run under FORCEd Row-Level Security. Must run AFTER
// requireRole (which sets req.ctx + req.principal). Holds a GUC-bound connection
// for the request and releases it when the response completes.
export function workspaceContext(db: Database): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const areq = req as AuthzRequest;
    const workspaceId = areq.ctx?.workspaceId;
    const principalId = areq.principal?.id;
    if (!workspaceId) {
      rejectMissingWorkspace(res, req.path);
      return;
    }
    db.acquireScopedClient({ workspaceId, principalId, label: `${req.method} ${req.path}` })
      .then((client) => {
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          void db.releaseScopedClient(client);
        };
        res.on('finish', release);
        res.on('close', release);
        dbContext.run({ client, workspaceId, principalId }, () => next());
      })
      .catch(() => {
        res.setHeader('Content-Type', 'application/problem+json');
        res
          .status(500)
          .json(ApiResponse.internalServerProblem('Failed to open workspace context', req.path));
      });
  };
}

// Bind the request to a principal-only RLS context (no specific workspace) for
// cross-workspace reads like "list my workspaces": the workspaces policy admits
// rows the current principal is a member of. Resolves the principal from req.user.
export function principalContext(db: Database): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const areq = req as AuthzRequest;
    const userId = areq.user?.id;
    if (!userId) {
      rejectAuth(res, req.path);
      return;
    }
    ensureHumanPrincipal(db, userId)
      .then((principal) => {
        if (!principal) {
          rejectForbidden(res, req.path, 'No principal for this user', ERROR_CODES.NOT_A_MEMBER);
          return;
        }
        areq.principal = principal;
        return db.acquireScopedClient({ principalId: principal.id, label: `${req.method} ${req.path}` }).then((client) => {
          let released = false;
          const release = (): void => {
            if (released) return;
            released = true;
            void db.releaseScopedClient(client);
          };
          res.on('finish', release);
          res.on('close', release);
          dbContext.run({ client, principalId: principal.id }, () => next());
        });
      })
      .catch(() => {
        res.setHeader('Content-Type', 'application/problem+json');
        res
          .status(500)
          .json(ApiResponse.internalServerProblem('Failed to open principal context', req.path));
      });
  };
}

// One authorization decision for both actor types (D8). Humans are checked
// against their workspace role; agents against their explicit capability set,
// and never against the human-only floor.
export async function can(
  db: Database,
  principal: Principal,
  primitive: string,
  ctx: Ctx
): Promise<boolean> {
  const meta = getPrimitiveMeta(primitive);

  if (principal.type === 'agent') {
    if (meta.humanOnly) return false;
    if (principal.workspaceId !== ctx.workspaceId) return false;
    // capabilities absent (Phase-2 JWT before WS7 capability projection) → safe-default false.
    return (principal.capabilities ?? []).includes(primitive);
  }

  const membership = await getMembership(db, ctx.workspaceId, principal.id);
  if (!membership) return false;
  if (meta.minRole && ROLE_RANK[membership.role] < ROLE_RANK[meta.minRole]) return false;
  return true;
}
