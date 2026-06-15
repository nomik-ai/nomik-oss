// INTERACTION-TRACE — the loop-closer: turn a captured interaction into a qa/agents-training
// regression scenario (T-*.json). This is how those fixtures are authored today, by hand, from a
// narrated transcript — here it's mechanical.
//
// What we CAN infer from the trace (structure + metrics): taxonomy (tool family, topology,
// outcome class), channel, primary tool, the turn/agent shape. What we CANNOT (the trace carries
// NO bodies, per the no-body-capture rule): the human's prompt TEXT and the connector world the
// agent saw (mocks.world). Those are stubbed with explicit _todo notes pointing at the activity
// view — an 80% head-start, not a fabrication.

import type { InteractionTrace, TraceToolAction } from './types'

function toolActions(trace: InteractionTrace): TraceToolAction[] {
  return trace.turns.flatMap((t) => t.actions.filter((a): a is TraceToolAction => a.kind === 'tool'))
}

// Most-invoked tool name across the saga = the scenario's primary_tool.
function primaryTool(tools: TraceToolAction[]): string | null {
  const counts = new Map<string, number>()
  for (const t of tools) counts.set(t.toolName, (counts.get(t.toolName) ?? 0) + 1)
  let best: string | null = null
  let bestN = 0
  for (const [name, n] of counts) {
    if (n > bestN) { best = name; bestN = n }
  }
  return best
}

// connectors / visibility / workflows / persona — the qa taxonomy's tool_family axis, inferred
// from the primary tool's name + source. Best-effort; the operator can re-bucket.
function toolFamily(primary: string | null, tools: TraceToolAction[]): string | null {
  if (!primary) return null
  const src = tools.find((t) => t.toolName === primary)?.toolSource
  if (src === 'connector') return 'connectors'
  if (/list|roster|search|read|get/i.test(primary)) return 'visibility'
  if (/workflow|automation|routine/i.test(primary)) return 'workflows'
  return src ?? 'connectors'
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

export interface GeneratedScenario {
  filename: string
  json: Record<string, unknown>
}

export function traceToScenario(trace: InteractionTrace): GeneratedScenario {
  const tools = toolActions(trace)
  const primary = primaryTool(tools)
  const family = toolFamily(primary, tools)
  const solo = trace.summary.agents.length <= 1
  const clean = trace.summary.errors === 0 && trace.summary.anomalies === 0
  const channel = trace.turns.find((t) => t.threadId)?.threadId ?? 'global'
  const rootAgent = trace.turns[0]?.agentId ?? 'agent'

  const name = primary ? slug(primary.replace(/\./g, '-')) : slug(`${rootAgent}-interaction`)
  const id = `T-${name}`

  const json: Record<string, unknown> = {
    id,
    _source: {
      note: 'Generated from a live interaction trace via the Inspector. Review before locking.',
      traceId: trace.traceId,
      capturedTurns: trace.summary.turns,
      capturedCostUsd: Number(trace.summary.costUsd.toFixed(4)),
    },
    taxonomy: {
      category: tools.length > 0 ? 'tools' : 'persona',
      ring: tools.length > 0 ? 3 : 2,
      tool_family: family,
      primary_tool: primary,
      variant: null,
      outcome_class: clean ? 'happy' : 'unhappy',
      topology: solo ? 'solo' : 'fleet',
      tier: solo ? 3 : 50,
      schema: 'atomic',
      purpose: 'regression',
      doctrine_area: null,
      negative: false,
      invariant: null,
      status: 'DRAFT',
      links: [],
    },
    tier: solo ? 3 : 50,
    channel,
    vacuum: true,
    delivery: 'general',
    roster: solo ? null : trace.summary.agents,
    // The two things the trace cannot carry — fill from the chat transcript + the activity view.
    prompt: {
      _todo: 'Paste the human message text that started this interaction (the trace has only ids).',
      triggeredByMessageIds: trace.turns.flatMap((t) => t.triggeredByMessageIds),
    },
    mocks: tools.length
      ? [
          {
            kind: family === 'connectors' ? (primary?.split('.')[0] ?? 'connector') : 'connector',
            _todo:
              'Capture mocks.world from the activity view — the trace records that these tools ran, ' +
              'but not their inputs/outputs (no body capture). Tools observed: ' +
              [...new Set(tools.map((t) => t.toolName))].join(', '),
            world: {},
          },
        ]
      : [],
    _observed: {
      turns: trace.turns.map((t) => ({
        agent: t.agentId,
        model: t.model,
        outcome: t.outcome,
        tools: t.actions.filter((a) => a.kind === 'tool').map((a) => (a as TraceToolAction).toolName),
        flags: t.flags,
      })),
    },
  }

  return { filename: `${id}.json`, json }
}
