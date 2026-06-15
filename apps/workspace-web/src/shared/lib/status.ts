import type { StatusKind } from '@nomik/ui'
import type { AgentLiveStatus } from '@/features/agents/types'

// Single source of truth for agent live-status presentation (was duplicated across components).
// next-UX P1 (frame 14) — the presentation derives from @nomik/ui's nine-state vocabulary:
// standby is RESTING (calm, muted), not a warning; connecting is the only transitional amber.
export const STATUS_KIND: Record<AgentLiveStatus, StatusKind> = {
  working: 'working',
  online: 'ok',
  standby: 'resting',
  connecting: 'warning',
  offline: 'offline',
}

export const STATUS_DOT: Record<AgentLiveStatus, string> = {
  working: 'bg-success',
  online: 'bg-success',
  standby: 'bg-muted-foreground/50',
  connecting: 'bg-warning',
  offline: 'bg-offline',
}

export const STATUS_LABEL: Record<AgentLiveStatus, string> = {
  working: 'working',
  online: 'online',
  standby: 'standby',
  connecting: 'connecting',
  offline: 'offline',
}

// next-UX UI-sanitization R2 — the cross-surface state vocabulary (frame 14: ONE language). A free
// workflow-run state word maps onto the nine-state StatusKind so a `<StatusChip>` reads the same on
// the board, the goal hub, and the run timeline. (task/approval variants live inline in their owning
// lanes' surfaces; add them here when a second consumer adopts them — not before.)
export function runStatusKind(state: string): StatusKind {
  switch (state) {
    case 'running': case 'pending': return 'working'
    case 'success': return 'ok'
    case 'gated': case 'waiting': return 'approval'
    case 'failed': case 'timed_out': case 'budget_exceeded': return 'error'
    default: return 'offline'
  }
}
