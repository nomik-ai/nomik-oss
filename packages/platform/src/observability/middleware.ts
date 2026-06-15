// 🟡 INFRASTRUCTURE — Express middleware that binds per-request log context.
//
// Mounted ONCE near the top of each service's middleware chain (after the
// JWT auth + workspaceContext but BEFORE any business handler). For every
// inbound request:
//   1. Generate a UUID requestId (or honour X-Request-Id from upstream)
//   2. Bind ctx = { requestId, workspaceId?, principalId? } in
//      AsyncLocalStorage via withLogContext
//   3. Set res.setHeader('X-Request-Id', requestId) so clients can quote it
//
// Every `logger.info(...)` inside the handler then carries the ctx fields
// at the top level of the JSON line — no plumbing required.

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getCurrentLogContext, withLogContext, type LogContext, type Logger } from './logger';

interface RequestWithCtx extends Request {
  /** Set by the auth middleware before this runs. Optional — non-auth
   *  routes (health, webhooks) won't have it. */
  user?: { id: string };
  /** Set by workspaceContext middleware before this runs. Optional for
   *  the same reason. */
  ctx?: { workspaceId: string };
}

export interface RequestLogContextOptions {
  /** Override the incoming-request-id header. Default 'x-request-id'. */
  requestIdHeader?: string;
  /** Extra ctx fields to merge in per request (lambda gets req + can read
   *  anything off it). Useful for things like a tenant header that the
   *  service knows about but the platform doesn't. */
  extraContext?: (req: Request) => LogContext;
}

/** Mount with `app.use(requestLogContext({...}))` near the top of the
 *  middleware chain. Idempotent — re-mounting is harmless (the second
 *  invocation observes a bound store and re-binds for the inner scope). */
export function requestLogContext(opts: RequestLogContextOptions = {}) {
  const headerName = opts.requestIdHeader ?? 'x-request-id';
  return (req: Request, res: Response, next: NextFunction): void => {
    const r = req as RequestWithCtx;
    // Accept any reasonable upstream request id (alphanumeric + dash + underscore,
    // 8-128 chars) so a load balancer / API gateway can prepend its own id and
    // we propagate it for cross-system correlation. Reject anything spicier
    // (semicolons, parens, etc.) to keep log lines safe to grep for.
    const incoming = req.header(headerName);
    const requestId = incoming && /^[A-Za-z0-9_-]{8,128}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', requestId);

    const ctx: LogContext = {
      requestId,
      ...(r.user?.id ? { principalId: r.user.id } : {}),
      ...(r.ctx?.workspaceId ? { workspaceId: r.ctx.workspaceId } : {}),
      ...(opts.extraContext ? opts.extraContext(req) : {}),
    };
    withLogContext(ctx, () => next());
  };
}

/** One row enqueued to a persistent request-log store on response-end. The
 *  shape mirrors `platform.request_log` (spec §5.9.7 / D-BO-28) so a store
 *  implementation maps it column-for-column. */
export interface RequestLogRow {
  requestId: string;
  service: string;
  route?: string;
  method: string;
  status: number;
  durationMs: number;
  principalId?: string;
  principalType?: string;
  ipAddress: string;
}

/** Persistent store for completed-request rows. Implementations are
 *  fire-and-forget: `enqueue` MUST NOT throw — every error is logged or
 *  silently dropped inside the store. The middleware does not await it. */
export interface RequestLogStore {
  enqueue(row: RequestLogRow): void;
}

export interface RequestLoggerOptions {
  /** Logger used to emit the http.request line. Pass the service's
   *  bootLogger so the line carries the {service} default-meta. */
  logger: Logger;
  /** Paths to skip — match is exact on req.path. Default ['/health',
   *  '/ready']: the curl-every-30s noise floor that bloated rev.2's
   *  accounts-api logs to 819 lines in 5 hours. */
  skipPaths?: string[];
  /** Optional persistent store (P1.8 / D-BO-28). When set, every completed
   *  request is also fire-and-forget enqueued to it after the stdout log
   *  line. When unset, behavior is identical to the pre-P1.8 logger.
   *  Requires `service` to also be set. */
  store?: RequestLogStore;
  /** Service name written as the `service` column when `store` is set.
   *  Has no effect when `store` is unset. */
  service?: string;
}

const DEFAULT_SKIP = new Set(['/health', '/ready']);

/** Express middleware that emits ONE structured `http.request` line per
 *  completed response with {method, path, status, durationMs}. Mount
 *  AFTER requestLogContext + body parsers, BEFORE business routes — that
 *  way the line picks up the requestId from AsyncLocalStorage and shows
 *  the final routed path (not "/").
 *
 *  Event name follows the `<domain>.<action>` convention from §4.1 L4 of
 *  OBSERVABILITY-AND-LOG-HYGIENE.md so the access log can be filtered
 *  with one predicate.
 *
 *  When `opts.store` is set (P1.8 / D-BO-28), the same handler also
 *  fire-and-forget enqueues a row to a persistent backing store. The
 *  default (no `store`) keeps the stdout-only behaviour unchanged. */
export function requestLogger(opts: RequestLoggerOptions) {
  if (opts.store && !opts.service) {
    throw new Error(
      'requestLogger: `service` is required when `store` is provided — the row.service column cannot be inferred',
    );
  }
  const skip = opts.skipPaths ? new Set(opts.skipPaths) : DEFAULT_SKIP;
  const store = opts.store;
  const serviceName = opts.service;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (skip.has(req.path)) {
      next();
      return;
    }
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Math.round(
        Number(process.hrtime.bigint() - startNs) / 1_000_000,
      );
      opts.logger.info('http.request', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs,
      });
      if (store && serviceName) {
        const ctx = getCurrentLogContext();
        // Without a requestId we can't link the row to a trace, and the column
        // is NOT NULL. Skip — stdout log line already captured the event.
        if (!ctx.requestId) return;
        // Route pattern as registered with Express (e.g. /v1/users/:id, not
        // /v1/users/abc) so the request_log aggregates cleanly by endpoint.
        // baseUrl is the mount prefix (e.g. /v1/auth); req.route.path is
        // the handler-relative pattern (e.g. /me). For catch-alls / 404s /
        // pre-match-middleware failures, req.route is undefined — fall back
        // to req.path (already routed-form post-middleware).
        const routedReq = req as Request & { route?: { path?: string } };
        const routePattern = routedReq.route?.path
          ? `${req.baseUrl ?? ''}${routedReq.route.path}`
          : req.path;
        store.enqueue({
          requestId: ctx.requestId,
          service: serviceName,
          route: routePattern,
          method: req.method,
          status: res.statusCode,
          durationMs,
          principalId: ctx.principalId,
          principalType: ctx.principalType,
          ipAddress: req.ip ?? '0.0.0.0',
        });
      }
    });
    next();
  };
}
