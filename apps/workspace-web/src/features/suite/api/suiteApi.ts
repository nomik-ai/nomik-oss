// Wire client for the suite marketplace read (next-UX P6, SMB-SUITE-SPEC §5). Workspace-flat (scoped by
// the X-Workspace-Id header, no :wsId in the path) — entitlements are per-workspace. GET
// /v1/modules/available runs the resolver server-side and returns the catalog with each module's resolved
// gating state. Same envelope + authed fetch as the cost dashboard. (Dev: vite proxies /v1/modules → :3103.)

import type { ResolvedModule } from './types'

class SuiteApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: unknown) {
    super(message)
  }
}

async function call<T>(path: string, workspaceId: string): Promise<T> {
  const headers = new Headers({ 'X-Workspace-Id': workspaceId })
  const res = await fetch(path, { headers, credentials: 'include' })
  let body: unknown = null
  try { body = await res.json() } catch { /* tolerate empty / non-JSON */ }
  const envelope = body as { success?: boolean; data?: T; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !envelope?.success) {
    throw new SuiteApiError(res.status, envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`, body)
  }
  return envelope.data as T
}

async function mutate(path: string, method: 'POST' | 'DELETE', workspaceId: string): Promise<void> {
  const headers = new Headers({ 'X-Workspace-Id': workspaceId })
  const res = await fetch(path, { method, headers, credentials: 'include' })
  let body: unknown = null
  try { body = await res.json() } catch { /* tolerate empty */ }
  const envelope = body as { success?: boolean; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !envelope?.success) {
    throw new SuiteApiError(res.status, envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`, body)
  }
}

export const suiteApi = {
  /** The module catalog with each module's resolved gating state + install state for this workspace. */
  available: (wsId: string) =>
    call<{ modules: ResolvedModule[] }>('/v1/modules/available', wsId).then((d) => d.modules),
  /** Activate an entitled module (owner-gated server-side). */
  install: (wsId: string, moduleId: string) =>
    mutate(`/v1/modules/${encodeURIComponent(moduleId)}/install`, 'POST', wsId),
  /** Deactivate a module (idempotent). */
  uninstall: (wsId: string, moduleId: string) =>
    mutate(`/v1/modules/${encodeURIComponent(moduleId)}`, 'DELETE', wsId),
}
