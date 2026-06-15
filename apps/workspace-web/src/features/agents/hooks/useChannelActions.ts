import { useCallback, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { restoreDraft } from './useDraft'
import { workspaceScopedKey } from '@/features/auth/activeWorkspace'
import { GLOBAL_CHANNEL_ID, type ChannelSummary, type MessageAudience, type Task } from '../types'
import {
  usePostMessage,
  useUpdateChannel,
  useDeleteChannel,
  useCancelAgent,
  useCancelAll,
  usePauseAgent,
  useWakeAgent,
  useStopAgent,
  useStartAgent,
} from './useAgentMessaging'
import { useChannelNavigation } from './useChannelNavigation'
import { useConfirm } from '@/shared/hooks/useConfirm'
import type { NewTaskInput } from '../components/BoardView'

interface UseChannelActionsArgs {
  selectedChannelId: string
  channel: ChannelSummary | undefined
  isBoard: boolean
  // Channel id when viewing a channel-scoped board (board.<channelId>) — new pipelines started from
  // there target that channel rather than the workspace-wide default.
  boardScope?: string
}

// Chat-specific mutations/handlers — messaging, current-channel lifecycle,
// agent control, approvals, board pipelines. Sidebar-only handlers (rename
// agent, delete-any-channel, create group, recreate agent) live in
// GlobalChannelSidebar — that component renders the dialogs from
// useAgentSidebarStore and owns its own mutations.
export function useChannelActions({
  selectedChannelId,
  channel,
  isBoard,
  boardScope,
}: UseChannelActionsArgs) {
  const { openChannel } = useChannelNavigation()
  const postMessage = usePostMessage(selectedChannelId)
  const updateChannel = useUpdateChannel()
  const deleteChannel = useDeleteChannel()
  const cancelAgent = useCancelAgent()
  const cancelAll = useCancelAll()
  const pauseAgent = usePauseAgent()
  const wakeAgent = useWakeAgent()
  const stopAgent = useStopAgent()
  const startAgent = useStartAgent()
  const confirm = useConfirm()

  const [resolving, setResolving] = useState<string | null>(null)
  const [startingWorkflow, setStartingWorkflow] = useState(false)

  // R15 — every handler is `useCallback`'d + the returned object is `useMemo`'d. Without
  // this, the hook returns a fresh object on every render, and any handler passed to a
  // React.memo'd child (most importantly `handleCancelAgent → MessageRow.onCancelAgent`)
  // looks like a changed prop every render → defeats the memo → every visible MessageRow
  // re-renders on every parent tick. React Compiler 1.0 is supposed to handle this but
  // bails out on non-trivial control flow + mutation, so we don't rely on it for the
  // perf-critical row prop. Defense-in-depth.

  // MENTIONS-PROTOCOL D-MEN-3 — `mentions` is the optional structured channel from the @-picker.
  // The picker emits agent ids (e.g. ['oracle']) or reserved tokens (['all'/'humans'/…]); the server
  // expands reserved tokens to concrete refs before publication.
  // MESSAGE-CORRECTION-SPEC — `opts.correctsId` makes this post a correction of a prior message.
  // A correction is a NORMAL message for routing — it dispatches by the channel's usual rules, so
  // correcting a message can re-engage the agent on the corrected text. correctsId is only a render
  // link. The "nobody was pinged" feedback therefore applies to corrections too (same as any post).
  // next-UX P1 (scoped messages) — `opts.audience` rides through to the post (server clamps).
  const handleSend = useCallback((content: string, opts?: { correctsId?: string; audience?: MessageAudience }) => {
    postMessage.mutate({ content, clientId: crypto.randomUUID(), correctsId: opts?.correctsId, audience: opts?.audience }, {
      onSuccess: (res) => {
        if (channel?.kind !== 'dm' && res.delivered.length === 0) {
          // Explain WHY nobody was pinged in terms of the channel's own setting, and point at where
          // to change it (the policy badge by the channel name opens channel settings). The common
          // case is a mention-gated channel; the rare "trigger:all but no live responder" case gets
          // a plainer line since the setting isn't the cause there.
          toast.info(
            channel?.policy.trigger !== 'all'
              ? 'Posted — but nobody was pinged: per this channel’s settings, agents only reply when you @mention them. Change who replies from the badge next to the channel name.'
              : 'Posted — but no agent was available to reply right now.',
          )
        }
      },
      onError: (e) => {
        restoreDraft(workspaceScopedKey(selectedChannelId), content) // the composer cleared on submit — give the text back
        toast.error(`Send failed: ${(e as Error).message}`)
      },
    })
  }, [postMessage, channel?.kind, selectedChannelId])

  const handleToggleQuiet = useCallback(() => {
    if (!channel) return
    updateChannel.mutate({ channelId: channel.id, patch: { quiet: !channel.quiet } }, { onError: (e) => toast.error((e as Error).message) })
  }, [channel, updateChannel])

  // Add agents to the current channel — backend's PATCH /channels/:id replaces
  // the member list, so send the union (existing agent members + new selections).
  // No-op on an empty selection so a "Cancel" doesn't trigger a write.
  const handleAddMembers = useCallback((newAgentIds: string[]) => {
    if (!channel || newAgentIds.length === 0) return
    const current = channel.members.filter((m) => m.kind === 'agent').map((m) => m.id)
    const merged = Array.from(new Set([...current, ...newAgentIds]))
    if (merged.length === current.length) return
    updateChannel.mutate(
      { channelId: channel.id, patch: { memberIds: merged } },
      {
        onSuccess: () => toast.success(`${newAgentIds.length === 1 ? 'Member' : `${newAgentIds.length} members`} added`),
        onError: (e) => toast.error((e as Error).message),
      }
    )
  }, [channel, updateChannel])

  const handleDelete = useCallback(async () => {
    if (!channel) return
    if (!(await confirm({ title: `Delete group #${channel.title}?`, tone: 'destructive', confirmLabel: 'Delete' }))) return
    deleteChannel.mutate(channel.id, {
      onSuccess: () => { openChannel(GLOBAL_CHANNEL_ID); toast.success('Group deleted') },
      onError: (e) => toast.error((e as Error).message),
    })
  }, [channel, deleteChannel, openChannel, confirm])

  const handleCancelAgent = useCallback((agentId: string) =>
    cancelAgent.mutate(agentId, { onSuccess: () => toast.success('Cancelling current turn…'), onError: (e) => toast.error((e as Error).message) }),
  [cancelAgent])

  const handleCancelAll = useCallback(() =>
    cancelAll.mutate(undefined, { onSuccess: () => toast.success('Cancelling all turns…'), onError: (e) => toast.error((e as Error).message) }),
  [cancelAll])

  // Pause = worker → standby (container stays running, wakes on next message). Cheap, reversible.
  const handlePauseAgent = useCallback((agentId: string) =>
    pauseAgent.mutate(agentId, { onSuccess: () => toast.success('Paused — wakes on next message'), onError: (e) => toast.error((e as Error).message) }),
  [pauseAgent])

  // Wake = explicit wake from standby. The next operator message auto-wakes too.
  const handleWakeAgent = useCallback((agentId: string) =>
    wakeAgent.mutate(agentId, { onSuccess: () => toast.success('Awake'), onError: (e) => toast.error((e as Error).message) }),
  [wakeAgent])

  // Stop = terminate the container (hits agents-api so metadata flips). Destructive; caller should confirm.
  const handleStopAgent = useCallback((agentId: string) =>
    stopAgent.mutate(agentId, { onSuccess: () => toast.success('Agent stopped — container terminated'), onError: (e) => toast.error((e as Error).message) }),
  [stopAgent])

  // Start = bring the container back up after Stop.
  const handleStartAgent = useCallback((agentId: string) =>
    startAgent.mutate(agentId, { onSuccess: () => toast.success('Starting agent…'), onError: (e) => toast.error((e as Error).message) }),
  [startAgent])

  const handleResolveApproval = useCallback((id: string, decision: 'approve' | 'deny') => {
    setResolving(id)
    agentMessagingApi
      .resolveApproval(id, decision)
      .then(() => toast.success(`Approval ${decision === 'approve' ? 'approved' : 'denied'}`))
      .catch((e) => toast.error((e as Error).message))
      .finally(() => setResolving(null))
  }, [])

  const handleStartWorkflow = useCallback((title: string, details: string) => {
    setStartingWorkflow(true)
    agentMessagingApi
      .startWorkflow(title, details, boardScope ?? (isBoard ? GLOBAL_CHANNEL_ID : selectedChannelId))
      .then((wf) => toast.success(`Pipeline started: ${wf.title}`, { description: 'spec → build → review' }))
      .catch((e) => toast.error(`Start failed: ${(e as Error).message}`))
      .finally(() => setStartingWorkflow(false))
  }, [boardScope, isBoard, selectedChannelId])

  const handleUpdateTask = useCallback((
    id: string,
    patch: { state?: Task['state']; title?: string; details?: string; priority?: Task['priority']; owners?: string[]; reviewers?: string[] }
  ) => {
    agentMessagingApi.updateTask(id, patch).catch((e) => toast.error(`Update failed: ${(e as Error).message}`))
  }, [])

  const handleCreateTask = useCallback((input: NewTaskInput) => {
    agentMessagingApi
      .createTask(input)
      .then((t) => toast.success(`Task created: ${t.title}`))
      .catch((e) => toast.error(`Create failed: ${(e as Error).message}`))
  }, [])

  // Runtime limit control: resume a budget-paused agent, or adjust its per-thread turn budget live.
  const handleControl = useCallback((agentId: string, action: 'resume' | 'set_thread_budget', value?: number) => {
    agentMessagingApi
      .controlAgent(agentId, action, value)
      .then(() => toast.success(action === 'resume' ? 'Resumed — thread budget reset' : `Thread budget set to ${value}`))
      .catch((e) => toast.error((e as Error).message))
  }, [])

  const sending = postMessage.isPending
  return useMemo(() => ({
    handleSend,
    handleToggleQuiet,
    handleAddMembers,
    handleDelete,
    handleCancelAgent,
    handleCancelAll,
    handlePauseAgent,
    handleWakeAgent,
    handleStopAgent,
    handleStartAgent,
    handleResolveApproval,
    handleStartWorkflow,
    handleUpdateTask,
    handleCreateTask,
    handleControl,
    resolving,
    startingWorkflow,
    sending,
  }), [
    handleSend, handleToggleQuiet, handleAddMembers, handleDelete,
    handleCancelAgent, handleCancelAll, handlePauseAgent, handleWakeAgent,
    handleStopAgent, handleStartAgent, handleResolveApproval, handleStartWorkflow,
    handleUpdateTask, handleCreateTask, handleControl,
    resolving, startingWorkflow, sending,
  ])
}
