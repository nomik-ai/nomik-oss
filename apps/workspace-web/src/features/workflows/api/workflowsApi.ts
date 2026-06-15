// Wire client for WS-WORKFLOWS HTTP surface. Same envelope as the rest of
// workspaces-api: `{ success, data, error, metadata }` per ApiResponse, and
// problem+json on error.
//
// Uses the global authed-fetch shim (installAuthedFetch at app boot) — every
// fetch automatically gets Authorization + silent refresh. We add
// X-Workspace-Id as a defense-in-depth header (matches the rest of
// workspace-web) even though the workspaceId is already in the URL.

import type { JsonSchema7ObjectType } from './jsonSchemaTypes'
import type {
  CreateRunBody,
  RunRow,
  StepKind,
  StepRunRow,
  WorkflowDetail,
  WorkflowRow,
  WorkflowSpec,
  WorkflowVersionRow,
} from './types'

export interface StepKindSchema {
  kind: StepKind
  inputSchema: JsonSchema7ObjectType
}

// A registered trigger row (camelCase mirror of workspace.workflow_trigger).
// The signing secret is never serialized — only the token + match metadata.
export interface WorkflowTrigger {
  id: string
  workflowId: string
  kind: 'webhook' | 'internal'
  matchSource: string | null
  webhookToken: string | null
  enabled: boolean
  createdAt: string
}

class WorkflowsApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: unknown) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit, workspaceId?: string): Promise<T> {
  const headers = new Headers(init?.headers ?? {})
  if (workspaceId && !headers.has('X-Workspace-Id')) {
    headers.set('X-Workspace-Id', workspaceId)
  }
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const res = await fetch(path, { ...init, headers, credentials: 'include' })
  let body: unknown = null
  try { body = await res.json() } catch { /* tolerate empty / non-JSON */ }
  const envelope = body as { success?: boolean; data?: T; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !envelope?.success) {
    const message = envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`
    throw new WorkflowsApiError(res.status, message, body)
  }
  return envelope.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}`

export const workflowsApi = {
  listWorkflows: (wsId: string, opts?: { includeArchived?: boolean }) => {
    const q = opts?.includeArchived ? '?includeArchived=true' : ''
    return call<{ workflows: WorkflowRow[] }>(`${base(wsId)}/workflows${q}`, undefined, wsId)
      .then((d) => d.workflows)
  },

  getWorkflow: (wsId: string, id: string) =>
    call<WorkflowDetail>(`${base(wsId)}/workflows/${encodeURIComponent(id)}`, undefined, wsId),

  createWorkflow: (wsId: string, spec: WorkflowSpec) =>
    call<{ workflow: WorkflowRow & { workspaceId: string }; version: unknown }>(
      `${base(wsId)}/workflows`,
      { method: 'POST', body: JSON.stringify({ spec }) },
      wsId,
    ),

  // Fetch a built-in template's validated spec by id (e.g. for the recipes
  // gallery "Start → instantiate workflow" flow + template fork).
  getTemplate: (wsId: string, templateId: string) =>
    call<{ spec: WorkflowSpec }>(
      `${base(wsId)}/workflow-templates/${encodeURIComponent(templateId)}`,
      undefined,
      wsId,
    ).then((d) => d.spec),

  // Mint a public signed webhook URL (or an internal-subject trigger) for a
  // saved workflow. The `secret` is returned ONCE — never re-fetchable.
  createTrigger: (
    wsId: string,
    workflowId: string,
    body: { kind: 'webhook' | 'internal'; source?: string },
  ) =>
    call<{ triggerId: string; webhookUrl?: string; secret?: string; signing?: Record<string, string> }>(
      `${base(wsId)}/workflows/${encodeURIComponent(workflowId)}/triggers`,
      { method: 'POST', body: JSON.stringify(body) },
      wsId,
    ),

  // List a workflow's registered triggers (so the panel can show + revoke a
  // leaked webhook URL). The signing secret is never returned here.
  listTriggers: (wsId: string, workflowId: string) =>
    call<{ triggers: WorkflowTrigger[] }>(
      `${base(wsId)}/workflows/${encodeURIComponent(workflowId)}/triggers`,
      undefined,
      wsId,
    ).then((d) => d.triggers),

  // Delete a trigger — the remediation for a leaked webhook URL/secret (the
  // public hook route 404s the instant the row is gone).
  deleteTrigger: (wsId: string, workflowId: string, triggerId: string) =>
    call<{ deleted: true }>(
      `${base(wsId)}/workflows/${encodeURIComponent(workflowId)}/triggers/${encodeURIComponent(triggerId)}`,
      { method: 'DELETE' },
      wsId,
    ),

  // Updates create a NEW version (idempotent on spec_hash — the server returns
  // the existing version if the spec didn't change). The path id MUST match
  // spec.id; the server overrides spec.id from the URL to enforce this.
  updateWorkflow: (wsId: string, id: string, spec: WorkflowSpec) =>
    call<{ workflow: WorkflowRow & { workspaceId: string }; version: unknown }>(
      `${base(wsId)}/workflows/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify({ spec }) },
      wsId,
    ),

  archiveWorkflow: (wsId: string, id: string) =>
    call<{ archived: true }>(
      `${base(wsId)}/workflows/${encodeURIComponent(id)}/archive`,
      { method: 'POST' },
      wsId,
    ),

  listVersions: (wsId: string, id: string) =>
    call<{ versions: WorkflowVersionRow[] }>(
      `${base(wsId)}/workflows/${encodeURIComponent(id)}/versions`,
      undefined,
      wsId,
    ).then((d) => d.versions),

  // Runs ──────────────────────────────────────────────────────────────────
  listRuns: (wsId: string, opts?: { workflowId?: string; status?: string; limit?: number }) => {
    const q = new URLSearchParams()
    if (opts?.workflowId) q.set('workflowId', opts.workflowId)
    if (opts?.status) q.set('status', opts.status)
    if (opts?.limit) q.set('limit', String(opts.limit))
    const qs = q.toString() ? `?${q.toString()}` : ''
    return call<{ runs: RunRow[] }>(`${base(wsId)}/workflow-runs${qs}`, undefined, wsId)
      .then((d) => d.runs)
  },

  getRun: (wsId: string, runId: string) =>
    call<{ run: RunRow }>(`${base(wsId)}/workflow-runs/${encodeURIComponent(runId)}`, undefined, wsId)
      .then((d) => d.run),

  listSteps: (wsId: string, runId: string) =>
    call<{ steps: StepRunRow[] }>(
      `${base(wsId)}/workflow-runs/${encodeURIComponent(runId)}/steps`,
      undefined,
      wsId,
    ).then((d) => d.steps),

  createRun: (wsId: string, body: CreateRunBody) =>
    call<{ runId: string; status: string }>(
      `${base(wsId)}/workflow-runs`,
      { method: 'POST', body: JSON.stringify(body) },
      wsId,
    ),

  cancelRun: (wsId: string, runId: string) =>
    call<{ cancelled: true }>(
      `${base(wsId)}/workflow-runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' },
      wsId,
    ),

  // Replay-from-step (B1) — dispatches a NEW run with the same workflow +
  // inputs, tagging triggerSource + triggerPayload so the audit trail links
  // the replay to its source. v1 walks the workflow from scratch; reusing
  // outputs for steps prior to the anchor is a future runner enhancement.
  replayFromStep: (wsId: string, runId: string, stepId: string) =>
    call<{ runId: string; status: string; sourceRunId: string; replayAnchor: string }>(
      `${base(wsId)}/workflow-runs/${encodeURIComponent(runId)}/replay-from/${encodeURIComponent(stepId)}`,
      { method: 'POST' },
      wsId,
    ),

  resumeRun: (wsId: string, runId: string) =>
    call<{ resumed: true }>(
      `${base(wsId)}/workflow-runs/${encodeURIComponent(runId)}/resume`,
      { method: 'POST' },
      wsId,
    ),

  // Static contract — body schemas for the 10 step kinds. Powers the editor's
  // typed auto-form for every kind (not just connector_action).
  listStepKindSchemas: (wsId: string) =>
    call<{ kinds: StepKindSchema[] }>(`${base(wsId)}/workflows/step-kinds/schemas`, undefined, wsId)
      .then((d) => d.kinds),
}

export { WorkflowsApiError }
