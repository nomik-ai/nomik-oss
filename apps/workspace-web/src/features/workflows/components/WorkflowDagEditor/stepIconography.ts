// Single source of truth for how each step kind is iconified + tinted in the
// canvas. Used by the palette chips, the canvas node, and the run-detail
// timeline so the visual language stays consistent across surfaces.

import {
  ArrowRightFromLine,
  Bot,
  BookOpen,
  Clipboard,
  Database,
  Filter,
  GitBranch,
  ListChecks,
  Send,
  ShieldCheck,
  Split,
  Timer,
  Wand2,
  type LucideIcon,
} from 'lucide-react'
import type { StepKind } from '../../api/types'

export interface StepKindMeta {
  icon: LucideIcon
  label: string
  description: string
  // Tailwind v4 token slot — referenced via inline style (token vars resolve
  // through the design system, see packages/ui/src/tokens.css).
  accent: string
}

export const STEP_KIND_META: Record<StepKind, StepKindMeta> = {
  connector_action: {
    icon: Send,
    label: 'Connector action',
    description: 'Call an external system via a connector (Slack post, refund, etc.)',
    accent: 'var(--color-signature)',
  },
  agent_task: {
    icon: Bot,
    label: 'Agent task',
    description: 'Delegate work to an agent and await a structured reply.',
    accent: 'var(--color-positive)',
  },
  board_task: {
    icon: Clipboard,
    label: 'Board task',
    description: 'Post a task on the Board; optionally wait for completion.',
    accent: 'var(--color-info)',
  },
  approval: {
    icon: ShieldCheck,
    label: 'Approval',
    description: 'Pause for a human (or agent) approval gate.',
    accent: 'var(--color-warning)',
  },
  wait: {
    icon: Timer,
    label: 'Wait',
    description: 'Sleep for a duration, until a condition, or until an event.',
    accent: 'var(--color-muted-foreground)',
  },
  branch: {
    icon: GitBranch,
    label: 'Branch',
    description: 'Conditional routing — first matching case wins, fallback to default.',
    accent: 'var(--color-brand)',
  },
  parallel: {
    icon: Split,
    label: 'Parallel',
    description: 'Fan out children; wait for all, race, or any-N to settle.',
    accent: 'var(--color-signature)',
  },
  sub_workflow: {
    icon: ListChecks,
    label: 'Sub-workflow',
    description: 'Invoke another workflow at a pinned version.',
    accent: 'var(--color-positive)',
  },
  transform: {
    icon: Wand2,
    label: 'Transform',
    description: 'Pure JSONata expression — shape data, no side effects.',
    accent: 'var(--color-info)',
  },
  knowledge_query: {
    icon: BookOpen,
    label: 'Knowledge query',
    description: 'Hybrid (RRF) retrieval over the workspace knowledge base.',
    accent: 'var(--color-warning)',
  },
  knowledge_write: {
    icon: Database,
    label: 'Knowledge write',
    description: 'Persist a learned item (memory / learning / gotcha / skill).',
    accent: 'var(--color-brand)',
  },
  emit_event: {
    icon: ArrowRightFromLine,
    label: 'Emit event',
    description: 'Publish to NATS for downstream consumers.',
    accent: 'var(--color-primary)',
  },
}

export const STEP_KIND_ORDER: StepKind[] = [
  'connector_action',
  'agent_task',
  'board_task',
  'approval',
  'wait',
  'branch',
  'parallel',
  'sub_workflow',
  'transform',
  'knowledge_query',
  'knowledge_write',
  'emit_event',
]

export { Filter }
