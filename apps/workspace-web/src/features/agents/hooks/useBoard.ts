import { useCallback, useEffect, useMemo, useState } from 'react'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { useSandboxEventSocket } from './useSandboxEventSocket'
import { type AgentEvent, type Approval, type FloorToken, type Task, type Workflow } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'

export interface OperatorMention {
  ts: string
  channelId: string
  from?: string // the agent who mentioned the operator
  preview: string // first ~120 chars of the message body
}

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id)
  if (i === -1) return [item, ...list]
  const next = list.slice()
  next[i] = item
  return next
}

export interface BoardState {
  tasks: Task[]
  approvals: Approval[]
  workflows: Workflow[]
  floors: Record<string, FloorToken> // channelId → who holds the floor
  mentions: OperatorMention[] // messages that @mention the operator (most recent last)
  connected: boolean
}

/**
 * The shared work board: backfills tasks + approvals from GET /board, then live-applies the
 * gateway's KV-watch events (kind board/approval/floor) from the same events WS the trace uses.
 * Always-on while the agents view is mounted so the operator is promptly asked for approvals.
 */
/** `enabled` gates the board fetch + events WS. Off-workspace shells (the account /
 *  organization pages) mount the provider for the rail's approvals context but have
 *  no workspace board to read — fetching the *last active* workspace's board there
 *  is meaningless and 403s/500s against runtime-api (archived / non-member / stale
 *  active id), spamming the console. Disabled → empty board, no requests. */
export function useBoard(enabled = true): BoardState {
  const [tasks, setTasks] = useState<Task[]>([])
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [workflows, setWorkflows] = useState<Workflow[]>([])
  const [floors, setFloors] = useState<Record<string, FloorToken>>({})
  const [mentions, setMentions] = useState<OperatorMention[]>([])

  // The board is keyed to the active workspace. WorkspaceLayout no longer
  // remounts this provider per-workspace (key={wsId}) — that remount blanked the
  // whole shell on every switch and defeated keepPreviousData. Instead we re-key
  // on the workspace id: re-backfill from the new workspace's /board and clear
  // the prior workspace's tasks/approvals so none of it lingers. The events WS
  // (useSandboxEventSocket → wsUrl) re-points on its own because this hook
  // re-renders when the active workspace changes.
  const workspaceId = useActiveWorkspaceId()
  // No workspace context (or explicitly disabled) → nothing to read.
  const active = enabled && !!workspaceId
  useEffect(() => {
    let cancelled = false
    // Drop the previous workspace's snapshot immediately — a switch must never
    // show another tenant's board while the new backfill is in flight.
    setTasks([]); setApprovals([]); setWorkflows([]); setFloors({}); setMentions([])
    if (!active) return () => { cancelled = true }
    agentMessagingApi
      .getBoard()
      .then(({ tasks, approvals }) => {
        if (cancelled) return
        setTasks(tasks)
        setApprovals(approvals)
      })
      .catch(() => { /* transport warming up */ })
    agentMessagingApi
      .listWorkflows()
      .then((wfs) => { if (!cancelled) setWorkflows(wfs) })
      .catch(() => { /* none yet */ })
    return () => { cancelled = true }
  }, [workspaceId, active])

  const apply = useCallback((e: AgentEvent) => {
    if (e.kind === 'board' && e.detail) {
      setTasks((prev) => upsert(prev, e.detail as Task))
    } else if (e.kind === 'approval' && e.detail) {
      setApprovals((prev) => upsert(prev, e.detail as Approval))
    } else if (e.kind === 'workflow' && e.detail) {
      const wf = (e.detail as { workflow?: Workflow }).workflow
      if (wf) setWorkflows((prev) => upsert(prev, wf))
    } else if (e.kind === 'floor') {
      const channelId = e.channelId
      if (!channelId) return
      if (e.event === 'released') {
        setFloors((prev) => { const next = { ...prev }; delete next[channelId]; return next })
      } else if (e.detail) {
        setFloors((prev) => ({ ...prev, [channelId]: e.detail as FloorToken }))
      }
    } else if (e.kind === 'message') {
      // An agent @mentioned the operator (or DM'd them). agentId is set only for agent-authored
      // posts (operator's own posts have agentId undefined), so this never self-notifies.
      // MENTIONS-PROTOCOL D-MEN-1 — detail.mentions is AgentRef[]; legacy events may still carry
      // a string[]. Handle both shapes defensively (read path is one-way INWARD).
      const d = e.detail as { mentions?: ReadonlyArray<{ id: string } | string>; content?: string } | undefined
      const opId = getOperatorId()
      const mentioned = d?.mentions?.some((m) => (typeof m === 'string' ? m === opId : m.id === opId))
      if (mentioned && e.agentId) {
        setMentions((prev) => [...prev.slice(-49), { ts: e.ts, channelId: e.channelId || '', from: e.agentId, preview: d?.content ?? '' }])
      }
    }
  }, [])

  const connected = useSandboxEventSocket(apply, active)

  // Stable identity keyed on content. This value is fanned out through
  // BoardContext to every surface's nav badge + BoardView + ApprovalsView +
  // sidebar; returning a fresh object literal each render would re-render all
  // of them whenever BoardProvider's parent (WorkspaceLayout) re-renders, even
  // when no board data changed.
  return useMemo(
    () => ({ tasks, approvals, workflows, floors, mentions, connected }),
    [tasks, approvals, workflows, floors, mentions, connected],
  )
}
