// 🔵 DOMAIN LAYER - Workflow (deterministic feature pipeline over the task board).
//
// P4: a supervisor turns a feature request into a linear graph of board tasks —
// spec → build → review → done — with deterministic stage transitions. Free chat stays
// for genuine discussion; the pipeline gives bounded forward progress with a defined "done".
// Each stage maps to a ROLE (matched against the role the gateway learns from heartbeats), so
// the right teammate is assigned automatically. See MULTI-AGENT-ORCHESTRATION-DESIGN.md §9 (P4).

export type WorkflowStageName = 'spec' | 'build' | 'review';
export type WorkflowStageState = 'pending' | 'active' | 'done';

export interface WorkflowStage {
  name: WorkflowStageName;
  roleMatch: string; // regex (string) matched against an agent's role to pick the owner
  taskId?: string; // the board task created for this stage
  state: WorkflowStageState;
}

export interface Workflow {
  id: string; // "wf-<uuid>"
  title: string;
  details: string;
  channelId: string;
  stages: WorkflowStage[];
  currentStage: number; // index into stages
  state: 'running' | 'done';
  createdAt: string;
  updatedAt: string;
}

export const WORKFLOWS_BUCKET = 'AGENT_WORKFLOWS';

// A pipeline stage as PURE DATA (no I/O — the domain stays pure). `acceptance` strings may use the
// `{title}` token, interpolated by the infra loader. The active pipeline can be overridden via config
// (SQUAD_PIPELINE_JSON / SQUAD_PIPELINE_FILE) — that read lives in the infrastructure layer, not here.
export interface PipelineStage {
  name: WorkflowStageName;
  roleMatch: string; // a HINT now (the stage task is created unclaimed; the right specialist claims it)
  titlePrefix: string;
  acceptance: string[];
}

/** Built-in default feature pipeline (fallback when no SQUAD_PIPELINE_* override is set). */
export const DEFAULT_PIPELINE: PipelineStage[] = [
  {
    // Piper (Senior Product Manager). "product manager"/"pm" but NOT "Product Designer" (Iris).
    name: 'spec',
    roleMatch: 'product manager|\\bpm\\b',
    titlePrefix: 'Spec',
    acceptance: ['Requirements + acceptance criteria written for "{title}"', 'Shared as an artifact under /workspace/projects'],
  },
  {
    // Remy/Tess (frontend), Devin/Bo (backend), Max (full-stack), legacy "software/developer".
    name: 'build',
    roleMatch: 'frontend|backend|full.?stack|software|developer',
    titlePrefix: 'Build',
    acceptance: ['Implemented to the spec', 'Runnable deliverable shared under /workspace/projects'],
  },
  {
    name: 'review',
    roleMatch: 'qa|release|review|test',
    titlePrefix: 'Review & QA',
    acceptance: ['Verified against the acceptance criteria', 'Pass/fail recorded on the task'],
  },
];
