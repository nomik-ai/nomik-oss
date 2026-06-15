// 🟣 PROVIDER-CLOUD — per-workspace real-egress context.
//
// MOCK_PROVIDER_CLOUD installs a PROCESS-GLOBAL wire interceptor (interceptor.ts):
// every connector network call is simulated, fail-closed, for the whole process.
// That's right for training/QA, but it means you can't connect a REAL account
// anywhere. This module carves out a per-WORKSPACE hole: a workspace listed in
// PROVIDER_CLOUD_REAL_WORKSPACES hits the REAL providers (real OAuth consent, real
// token exchange, real action egress) while every OTHER workspace stays fully
// mocked in the SAME process.
//
// Mechanism: an AsyncLocalStorage carries the request's workspaceId down to the
// interceptor's per-request decision points (the undici intercept matcher + the
// enableNetConnect predicate + the nock reply callback — all evaluated per request).
// `bindEgressContext()` is mounted right AFTER `workspaceContext` (which sets
// req.ctx.workspaceId) on every connector route, so the store covers OAuth start/
// callback, credential validation, and action dispatch alike. The broker path
// (automation-triggered actions, no HTTP) binds it explicitly around its dispatch.
//
// Fail-safe: empty allowlist ⇒ `currentWorkspaceIsReal()` is always false ⇒
// byte-identical to today (everything mocked). A non-listed workspace is never
// real, so the mock stays fail-closed for every tenant except the one(s) opted in.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import { liveEnv } from '../../../infrastructure/config/environment';

interface EgressStore {
  readonly workspaceId: string;
}

const egressContext = new AsyncLocalStorage<EgressStore>();

/** Is this workspace opted into REAL provider egress (PROVIDER_CLOUD_REAL_WORKSPACES)? */
export function isRealWorkspace(workspaceId: string | undefined | null): boolean {
  if (!workspaceId) return false;
  const real = liveEnv.providerCloudRealWorkspaces();
  return real.length > 0 && real.includes(workspaceId);
}

/** Does the CURRENT egress (read from ALS) belong to a real-connector workspace?
 *  The interceptor calls this per request to decide simulate-vs-real. Returns false
 *  when there is no ambient workspace (no store) — fail-closed to the mock. */
export function currentWorkspaceIsReal(): boolean {
  return isRealWorkspace(egressContext.getStore()?.workspaceId);
}

/** Run `fn` with the workspace bound — used by the broker (non-HTTP) dispatch path. */
export function runWithEgressWorkspace<T>(workspaceId: string, fn: () => T): T {
  return egressContext.run({ workspaceId }, fn);
}

/** Express middleware — mount AFTER workspaceContext so req.ctx.workspaceId is set.
 *  Binds the workspace for the whole downstream request (OAuth, validation, actions)
 *  so the interceptor can read it across awaits. No workspace ⇒ pass through unbound. */
export function bindEgressContext(): RequestHandler {
  return (req, _res, next) => {
    const workspaceId = (req as { ctx?: { workspaceId?: string } }).ctx?.workspaceId;
    if (workspaceId) egressContext.run({ workspaceId }, () => next());
    else next();
  };
}
