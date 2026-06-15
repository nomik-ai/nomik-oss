// Public surface of the workflows module — what server.ts consumes.
//
// (Single-construction-site pattern mirrors modules/connectors/index.ts.)

export { WorkflowsModule } from './application/WorkflowsModule';
export { WorkflowScheduler } from './application/WorkflowScheduler';
export { WorkflowEventTrigger } from './application/WorkflowEventTrigger';
export { BuiltInWorkflowInstaller, type InstallResult } from './application/BuiltInWorkflowInstaller';
export { WorkflowsController } from './presentation/WorkflowsController';
export { createWorkflowRoutes } from './presentation/workflowRoutes';
export { WorkflowHookController, createWorkflowHookRoutes } from './presentation/workflowHookRoutes';
export { WorkflowRunner } from './infrastructure/WorkflowRunner';
export { PostgresWorkflowRepository } from './infrastructure/PostgresWorkflowRepository';
export type { WorkflowRepository } from './domain/WorkflowRepository';
export type { WorkflowSpec, RunStatus, StepRunStatus, WorkflowRunRow, WorkflowStepRunRow } from './domain/types';
