// 🟢 DOMAIN LAYER — workflows persistence contract (W9 repo-interface extraction).
//
// `PostgresWorkflowRepository` (infrastructure) implements it; consumers (the runner,
// scheduler, event trigger, installer, controller, hook routes, module) type their
// dependency as THIS interface. Pure TS — no pg/express. The write-input shapes
// (CreateWorkflowInput / CreateRunInput / CreateRunResult) live in domain/types.ts.

import type {
  CreateRunInput,
  CreateRunResult,
  CreateWorkflowInput,
  RunStatus,
  StepRunStatus,
  WorkflowRow,
  WorkflowRunRow,
  WorkflowStepRunRow,
  WorkflowTriggerRow,
  WorkflowVersionRow,
} from './types';

export interface WorkflowRepository {
  // ── workflows ────────────────────────────────────────────────────────────
  listByWorkspace(workspaceId: string, opts?: { includeArchived?: boolean }): Promise<WorkflowRow[]>;
  getById(workspaceId: string, id: string): Promise<WorkflowRow | null>;
  create(input: CreateWorkflowInput): Promise<{ workflow: WorkflowRow; version: WorkflowVersionRow }>;
  update(input: CreateWorkflowInput): Promise<{ workflow: WorkflowRow; version: WorkflowVersionRow }>;
  promote(workspaceId: string, workflowId: string, version: number): Promise<WorkflowRow | null>;
  archive(workspaceId: string, id: string): Promise<boolean>;

  // ── versions ─────────────────────────────────────────────────────────────
  getVersion(workspaceId: string, workflowId: string, version: number): Promise<WorkflowVersionRow | null>;
  findWebhookWorkflowsForSource(
    workspaceId: string,
    sources: string[],
  ): Promise<Array<{ workflowId: string; filter: unknown }>>;
  listVersions(workspaceId: string, workflowId: string): Promise<WorkflowVersionRow[]>;

  // ── triggers ─────────────────────────────────────────────────────────────
  createTrigger(input: {
    workspaceId: string;
    workflowId: string;
    kind: 'webhook' | 'internal';
    matchSource?: string | null;
    matchFilter?: unknown;
    webhookToken?: string | null;
    webhookSecretCiphertext?: string | null;
    createdBy: string;
  }): Promise<WorkflowTriggerRow>;
  listTriggersForWorkflow(workspaceId: string, workflowId: string): Promise<WorkflowTriggerRow[]>;
  deleteTrigger(workspaceId: string, workflowId: string, triggerId: string): Promise<boolean>;
  getTriggerByToken(token: string): Promise<{
    id: string;
    workspaceId: string;
    workflowId: string;
    matchFilter: unknown;
    webhookSecretCiphertext: string | null;
    enabled: boolean;
  } | null>;

  // ── runs ─────────────────────────────────────────────────────────────────
  createRun(input: CreateRunInput): Promise<CreateRunResult>;
  deleteIdem(workspaceId: string, idemKey: string): Promise<void>;
  getRun(workspaceId: string, runId: string): Promise<WorkflowRunRow | null>;
  listRunsByWorkspace(
    workspaceId: string,
    opts?: { workflowId?: string; status?: RunStatus; limit?: number },
  ): Promise<WorkflowRunRow[]>;
  claimForResume(workspaceId: string, runId: string, fromStatus: RunStatus): Promise<boolean>;
  markStepRunning(workspaceId: string, runId: string, stepId: string): Promise<boolean>;
  listDueWaits(workspaceId: string, limit?: number): Promise<WorkflowRunRow[]>;
  listLiveRuns(workspaceId: string): Promise<WorkflowRunRow[]>;
  setRunStatus(
    workspaceId: string,
    runId: string,
    status: RunStatus,
    patch?: { currentStepId?: string | null; error?: WorkflowRunRow['error']; outputs?: Record<string, unknown>; wakeAt?: Date | null },
  ): Promise<void>;
  addRunCost(workspaceId: string, runId: string, deltaCents: number): Promise<void>;

  // ── step runs ────────────────────────────────────────────────────────────
  insertStepRun(input: {
    workspaceId: string;
    runId: string;
    stepId: string;
    attempt: number;
    kind: string;
    status: StepRunStatus;
    inputs?: unknown;
    output?: unknown;
    error?: WorkflowStepRunRow['error'];
    completedAt?: Date | null;
    costUsdCents?: number;
  }): Promise<WorkflowStepRunRow>;
  listStepRuns(workspaceId: string, runId: string): Promise<WorkflowStepRunRow[]>;
  latestAttempt(workspaceId: string, runId: string, stepId: string): Promise<WorkflowStepRunRow | null>;
}
