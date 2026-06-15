// 🟡 HTTP middleware — reject a non-UUID path param with a clean 400 BEFORE it reaches a uuid-typed
// query. Without it, Postgres raises 22P02 ("invalid input syntax for type uuid"), which controllers
// catch and surface as a generic 500 — a crash-as-500 footgun (DEEP-AUDIT-2026-06-15 §re-verify P1-29).
//
// One canonical home for the UUID regex + the guard. The `UUID_RE = /^[0-9a-f]{8}-…/i` literal had
// been copy-pasted into a dozen controllers/routes (agents-api, runtime-api SandboxSessionController,
// workspaces-api Board/Goal/Audit/Knowledge controllers, the persona + team routes, …); new call
// sites should import `requireUuidParam` / `isUuid` from here instead of re-declaring it.

import type { RequestHandler } from 'express';
import { ApiResponse } from './ApiResponse';

/** Canonical UUID matcher — any version, case-insensitive. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True iff `value` is a canonical UUID string. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Express middleware: 400 (problem+json, code BAD_REQUEST) when `req.params[param]` is not a UUID;
 *  otherwise next(). Mount it before the handler on every `:id`-style route whose param feeds a
 *  uuid-typed column. */
export function requireUuidParam(param: string): RequestHandler {
  return (req, res, next) => {
    if (isUuid((req.params as Record<string, unknown>)[param])) {
      next();
      return;
    }
    res.status(400).json(
      ApiResponse.problemDetails('bad-request', 'Bad Request', 400, `${param} must be a UUID`, req.path, { code: 'BAD_REQUEST' }),
    );
  };
}
