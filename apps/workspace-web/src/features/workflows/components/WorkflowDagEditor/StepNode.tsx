import { memo } from 'react'
import { Box } from 'lucide-react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import type { StepBase, StepKind } from '../../api/types'
import { STEP_KIND_META } from './stepIconography'

export interface StepNodeData {
  step: StepBase
  isSelected: boolean
  // Server-truth state from the step_run table OR the live WS stream.
  // Drives the status pill on the node.
  status?: 'running' | 'success' | 'failed' | 'skipped' | 'gated'
  // True for the transient drag-preview node that follows the cursor while
  // the user is dragging a palette chip over the canvas. Rendered translucent
  // + dashed border so it's clearly not yet committed.
  isPreview?: boolean
  [key: string]: unknown
}

const STATUS_COLOR: Record<NonNullable<StepNodeData['status']>, string> = {
  running: 'bg-warning/90 text-warning-foreground',
  success: 'bg-success/90 text-success-foreground',
  failed: 'bg-destructive text-destructive-foreground',
  skipped: 'bg-muted text-muted-foreground',
  gated: 'bg-info/90 text-info-foreground',
}

// Generic per-step canvas node. All 10 step kinds use the same chrome — the
// kind-specific config lives in the right-side panel; the canvas is for
// shape + flow. Tinted by kind so the eye can scan the DAG without reading
// each label.
function StepNodeImpl({ data }: NodeProps) {
  const nodeData = data as StepNodeData
  // meta?. guard: an unknown/newer step kind must never white-screen the canvas
  // (the other surfaces — StepRunCard, RunGanttChart — already degrade gracefully).
  const meta = STEP_KIND_META[nodeData.step.kind as StepKind]
  const IconCmp = meta?.icon ?? Box
  const label = nodeData.step.name || nodeData.step.id

  return (
    <div
      className={`min-w-[15rem] rounded-lg border bg-background/95 shadow-sm transition-shadow ${
        nodeData.isPreview
          ? 'border-dashed border-primary/60 opacity-70 shadow-none pointer-events-none'
          : nodeData.isSelected
            ? 'border-primary shadow-md'
            : 'border-border'
      }`}
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !bg-border" />
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <IconCmp aria-hidden className="h-4 w-4 shrink-0" style={{ color: meta?.accent ?? 'var(--color-primary)' }} />
        <span className="flex-1 truncate text-sm font-medium">{label}</span>
        {nodeData.status ? (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-label-xs font-semibold uppercase tracking-wide ${STATUS_COLOR[nodeData.status]}`}
          >
            {nodeData.status}
          </span>
        ) : null}
      </div>
      <div className="px-3 py-2 text-code-xs text-muted-foreground">
        <div className="font-mono">{nodeData.step.id}</div>
        <div className="mt-0.5 truncate">{stepSummary(nodeData.step)}</div>
      </div>
      <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !bg-border" />
    </div>
  )
}

function stepSummary(step: StepBase): string {
  switch (step.kind) {
    case 'connector_action':
      return `${step['connector'] ?? '—'} · ${step['action'] ?? '—'}`
    case 'agent_task':
      return typeof step['prompt'] === 'string' ? (step['prompt'] as string).slice(0, 60) : 'agent task'
    case 'board_task':
      return typeof step['title'] === 'string' ? (step['title'] as string) : 'board task'
    case 'approval':
      return typeof step['action'] === 'string' ? (step['action'] as string) : 'approval gate'
    case 'wait': {
      const until = step['until'] as { kind: string; value?: string } | undefined
      if (!until) return 'wait'
      if (until.kind === 'duration') return `wait ${until.value ?? ''}`
      return `wait (${until.kind})`
    }
    case 'branch': {
      const cases = step['cases'] as unknown[] | undefined
      return `${cases?.length ?? 0} case(s)`
    }
    case 'parallel': {
      const children = step['children'] as unknown[] | undefined
      return `${children?.length ?? 0} branch(es)`
    }
    case 'sub_workflow':
      return `${step['workflow_id'] ?? '—'} v${step['version'] ?? '?'}`
    case 'transform':
      return typeof step['expression'] === 'string' ? (step['expression'] as string).slice(0, 60) : 'transform'
    case 'emit_event':
      return typeof step['subject'] === 'string' ? (step['subject'] as string) : 'emit'
    case 'knowledge_query':
      return typeof step['query'] === 'string' ? `query: ${(step['query'] as string).slice(0, 48)}` : 'knowledge query'
    case 'knowledge_write':
      return typeof step['knowledge_type'] === 'string' ? `write ${step['knowledge_type'] as string}` : 'knowledge write'
    default:
      return step.kind
  }
}

export const StepNode = memo(StepNodeImpl)
