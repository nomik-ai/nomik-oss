import type { AgentEvent } from '../types'

interface TypeMeta {
  label: string
  cls: string // badge color classes — Tier-2 semantic tokens only (T5)
  noise?: boolean
}

// A colored, human label per event so the trace is scannable at a glance.
// Uses semantic tokens (positive/warning/negative/info/signature) — no raw Tailwind hues.
export function eventMeta(e: AgentEvent): TypeMeta {
  if (e.kind === 'presence')      return { label: 'heartbeat', cls: 'bg-muted text-muted-foreground', noise: true }
  if (e.kind === 'message')       return { label: 'message',   cls: 'bg-info-tint text-info' }
  if (e.kind === 'approval')      return { label: 'approval',  cls: 'bg-warning-tint text-warning' }
  if (e.kind === 'floor')         return { label: 'floor',     cls: 'bg-warning-tint text-warning' }
  if (e.kind === 'board')         return { label: 'board',     cls: 'bg-signature-tint text-signature' }
  if (e.kind === 'workflow')      return { label: 'pipeline',  cls: 'bg-signature-tint text-signature' }
  if (e.kind === 'orchestration') return { label: 'self-org',  cls: 'bg-info-tint text-info' }
  switch (e.event) {
    case 'tool_use':       return { label: 'tool',      cls: 'bg-warning-tint text-warning' }
    case 'assistant_text': return { label: 'thinking',  cls: 'bg-primary/12 text-primary' }
    case 'turn_result':    return { label: 'done',      cls: 'bg-positive-tint text-positive' }
    // Self-healing recovery (AGENT-RESILIENCE-AND-SELF-HEALING.md): the agent caught + fixed a problem.
    case 'history_repaired': return { label: 'self-healed', cls: 'bg-warning-tint text-warning' }
    case 'compacted':        return { label: 'compacted',   cls: 'bg-info-tint text-info' }
    case 'inbox_recv':     return { label: 'inbox',     cls: 'bg-info-tint text-info' }
    case 'inbox_skip':     return { label: 'skipped',   cls: 'bg-muted text-muted-foreground', noise: true }
    case 'session_init':   return { label: 'session',   cls: 'bg-muted text-muted-foreground' }
    case 'worker_start':   return { label: 'online',    cls: 'bg-positive-tint text-positive' }
    case 'standby':        return { label: 'resting',   cls: 'bg-muted text-muted-foreground', noise: true }
    case 'wake':           return { label: 'awake',     cls: 'bg-positive-tint text-positive' }
    case 'muted':          return { label: 'paused',    cls: 'bg-warning-tint text-warning' }
    case 'resume_failed':  return { label: 'warning',   cls: 'bg-negative-tint text-negative' }
    case 'cancelled':      return { label: 'cancelled', cls: 'bg-negative-tint text-negative' }
    default:               return { label: e.event || 'event', cls: 'bg-muted text-muted-foreground' }
  }
}
