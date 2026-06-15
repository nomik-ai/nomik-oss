// Per-request operator context. An AsyncLocalStorage carries the authenticated human
// principal for the duration of an Express request, so every Gateway / use-case call
// that needs the operator reads the *caller's* identity rather than a process-wide
// singleton. Set by the runtime-api auth middleware (which wraps `next()` in `run`);
// read by Gateway request-path methods + RecreateAgentUseCase.
//
// Background loops (NATS consumers, KV watchers) run OUTSIDE any request and must NOT
// rely on this — they classify principals via NatsAgentMessagingGateway.isHuman(...).

import { AsyncLocalStorage } from 'async_hooks';

export interface OperatorContext {
  principalId: string;
  principalName: string;
  workspaceId?: string;
}

export const operatorContext = new AsyncLocalStorage<OperatorContext>();

export function currentOperator(): OperatorContext | undefined {
  return operatorContext.getStore();
}

export function requireOperator(): OperatorContext {
  const ctx = operatorContext.getStore();
  if (!ctx) throw new Error('No operator in request context — call from inside an authenticated request');
  return ctx;
}

/** Thrown by assertCallerOwnsAgentWorkspace when the caller's workspace differs from the
 *  agent's authoritative workspace. Distinct type so controllers map it to 403 instead of 500. */
export class CrossWorkspaceAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrossWorkspaceAccessError';
  }
}

/** Assert the (already-resolved) agent's workspace matches the request's caller workspace.
 *
 *  Same shape as the R2-HIGH-1 guard in WorkspaceFileService.root: the resolver is
 *  authoritative (returns the agent's real workspace), so any path that uses the resolved
 *  workspace to read/write/spawn for the agent must check the caller has access to it.
 *  requireRole only gates membership of the X-Workspace-Id header, never that the header
 *  matches the agent's owning workspace.
 *
 *  Background contexts (no operator) bypass the check — internal callers operate without
 *  a caller-workspace concept; the HTTP boundary is the right gate. */
export function assertCallerOwnsAgentWorkspace(agentId: string, agentWorkspaceId: string): void {
  const callerWs = currentOperator()?.workspaceId;
  if (callerWs && callerWs !== agentWorkspaceId) {
    throw new CrossWorkspaceAccessError(`agent ${agentId} belongs to a different workspace`);
  }
}
