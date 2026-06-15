// Sensible per-kind defaults used when a palette chip seeds a new step into
// the canvas. Keep these in sync with the Zod schemas server-side so the
// first save round-trips cleanly without the user having to know what each
// kind needs.

import type { StepBase, StepKind } from '../../api/types'

let counter = 0

export function nextStepId(kind: StepKind): string {
  counter += 1
  return `${kind}_${counter}`
}

export function defaultStepFor(kind: StepKind): StepBase {
  const id = nextStepId(kind)
  switch (kind) {
    case 'connector_action':
      return {
        id,
        kind,
        name: 'Call connector',
        connector: 'slack',
        action: 'post_message',
        inputs: {},
      } as StepBase
    case 'agent_task':
      return {
        id,
        kind,
        name: 'Ask an agent',
        agent: { id: 'oracle' },
        prompt: 'Summarize the inputs and decide a next step.',
        max_reprompts: 3,
      } as StepBase
    case 'board_task':
      return {
        id,
        kind,
        name: 'New board task',
        title: 'Follow up',
        priority: 'medium',
        wait_for_done: false,
      } as StepBase
    case 'approval':
      return {
        id,
        kind,
        name: 'Get approval',
        action: 'Approve next step',
        approver: { role: 'admin' },
        on_timeout: 'fail',
      } as StepBase
    case 'wait':
      return {
        id,
        kind,
        name: 'Wait',
        until: { kind: 'duration', value: '5m' },
        on_timeout: 'continue',
      } as StepBase
    case 'branch':
      return {
        id,
        kind,
        name: 'Branch',
        cases: [{ when: 'true', goto: 'TODO_step_id' }],
        default: { goto: 'TODO_step_id' },
      } as StepBase
    case 'parallel':
      return {
        id,
        kind,
        name: 'Parallel',
        strategy: 'all',
        children: [[]],
      } as StepBase
    case 'sub_workflow':
      return {
        id,
        kind,
        name: 'Sub-workflow',
        workflow_id: 'wf_target',
        version: 1,
        inputs: {},
      } as StepBase
    case 'transform':
      return {
        id,
        kind,
        name: 'Transform',
        expression: '$',
      } as StepBase
    case 'knowledge_query':
      return {
        id,
        kind,
        name: 'Knowledge query',
        query: '',
        k: 10,
      } as StepBase
    case 'knowledge_write':
      return {
        id,
        kind,
        name: 'Knowledge write',
        knowledge_type: 'learning',
        body: '',
      } as StepBase
    case 'emit_event':
      return {
        id,
        kind,
        name: 'Emit',
        subject: 't.example.event',
        payload: {},
      } as StepBase
  }
}
