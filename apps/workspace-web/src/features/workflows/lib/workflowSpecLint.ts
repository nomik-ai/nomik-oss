// Structural linter for a WorkflowSpec — fast, dependency-free, and runs
// in the YAML editor on every keystroke. Catches gross errors so the user
// gets immediate feedback; the server-side
// services/workspaces-api/src/modules/workflows/types.ts::lintSpec stays
// the source of truth for the deep validation (cycle detection, JSONata
// parse, connector-action registry resolution) at save time.

import { STEP_KINDS, type StepKind } from '../api/types'

const ID_RE = /^[a-z][a-z0-9_]{0,63}$/i
const WF_ID_RE = /^wf_[a-z0-9_-]+$/i

export function lintWorkflowSpec(input: unknown): string[] {
  const errors: string[] = []
  if (!isRecord(input)) {
    errors.push('spec must be an object')
    return errors
  }

  // Top-level required keys
  if (typeof input.id !== 'string' || !WF_ID_RE.test(input.id)) {
    errors.push("id: must match /^wf_[a-z0-9_-]+$/i")
  }
  if (typeof input.name !== 'string' || input.name.trim() === '') {
    errors.push('name: required')
  }
  if (input.visibility !== 'private') {
    errors.push("visibility: only 'private' is supported in v1 (D-WF-4)")
  }
  if (input.durability && input.durability !== 'standard' && input.durability !== 'long_running') {
    errors.push("durability: must be 'standard' or 'long_running'")
  }
  // long_running is supported (gap F — durable waits suspend + resume); no longer rejected.

  // Trigger
  if (!isRecord(input.trigger) || typeof input.trigger.kind !== 'string') {
    errors.push('trigger: required object with kind')
  }

  // Steps — must be a non-empty array
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    errors.push('steps: required (non-empty array)')
    return errors
  }

  const ids = new Set<string>()
  for (const [index, raw] of input.steps.entries()) {
    if (!isRecord(raw)) {
      errors.push(`steps[${index}]: must be an object`)
      continue
    }
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) {
      errors.push(`steps[${index}].id: invalid identifier (got ${JSON.stringify(raw.id)})`)
    } else if (ids.has(raw.id)) {
      errors.push(`steps[${index}].id: duplicate id "${raw.id}"`)
    } else {
      ids.add(raw.id)
    }
    if (typeof raw.kind !== 'string' || !STEP_KINDS.includes(raw.kind as StepKind)) {
      errors.push(`steps[${index}].kind: must be one of ${STEP_KINDS.join('|')}`)
    }
  }

  // goto targets must resolve (branch steps only — the other gotos are computed)
  for (const [index, raw] of input.steps.entries()) {
    if (!isRecord(raw) || raw.kind !== 'branch') continue
    const cases = Array.isArray(raw.cases) ? raw.cases : []
    for (const c of cases) {
      if (isRecord(c) && typeof c.goto === 'string' && !ids.has(c.goto)) {
        errors.push(`steps[${index}].cases: goto "${c.goto}" does not match any step id`)
      }
    }
    if (isRecord(raw.default) && typeof raw.default.goto === 'string' && !ids.has(raw.default.goto)) {
      errors.push(`steps[${index}].default.goto: "${raw.default.goto}" does not match any step id`)
    }
  }

  return errors
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
