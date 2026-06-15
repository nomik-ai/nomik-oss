import { useCallback } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import {
  useFleetRoster, getPersonaForAgent, getModelForAgent, DEFAULT_MODEL,
} from '@/features/sessions/agentCatalog'
import {
  useAgents, useChannels, useSetAlias, useDeleteChannel, useCreateGroup, useRecreateAgent,
} from '../hooks/useAgentMessaging'
import { useAgentIdentity } from '../hooks/useAgentIdentity'
import { useChannelNavigation } from '../hooks/useChannelNavigation'
import { useAgentSidebarStore } from '../stores/agentSidebarStore'
import { GLOBAL_CHANNEL_ID, type ChannelPolicy } from '../types'
import { ChannelSidebar } from './ChannelSidebar'
import { CreateGroupDialog } from './CreateGroupDialog'
import { RecreateAgentDialog } from './RecreateAgentDialog'
import { ApiError } from '../api/agent-messaging-api'

/**
 * Self-contained channel sidebar — drops into any WorkspaceShell.sidebar slot
 * without prop-drilling. The Slack pattern: the channel list never goes away,
 * regardless of which surface (Chat / Terminal / Files / Workflows) you're
 * looking at.
 *
 * Owns its own data + mutations:
 *   - channels + agents via shared React Query caches (cheap to subscribe on
 *     any surface; the queries are already mounted by other consumers)
 *   - selectedChannelId is URL-derived (`/c/:channelId`) — when not on chat,
 *     no row is "selected"; clicking a channel navigates to chat with it
 *     selected
 *   - sidebar mutations (rename agent, delete channel, create group, recreate
 *     agent) wired locally — only the four needed for sidebar affordances,
 *     not the full useChannelActions pile
 *   - CreateGroupDialog + RecreateAgentDialog rendered here; dialog visibility
 *     comes from useAgentSidebarStore so AgentDashboard (or any other
 *     non-sidebar caller) can open recreate too
 */
export function GlobalChannelSidebar() {
  const { channelId, wsId = '' } = useParams<{ channelId: string; wsId: string }>()
  const navigate = useNavigate()
  const selectedChannelId = channelId ?? ''
  const { openChannel, openMedia } = useChannelNavigation()

  const { data: agents = [] } = useAgents()
  const { data: channels = [] } = useChannels()
  const { labelOf } = useAgentIdentity(agents)
  const fleet = useFleetRoster()
  // Nomik (the orchestrator) is pre-selected when creating a channel — found by its roster role,
  // not a hardcoded id. Graceful no-op if this workspace's roster has no oracle agent.
  const oracleId = agents.find((a) => (fleet.byId.get(a.id)?.role ?? '').toLowerCase() === 'oracle')?.id

  const setAlias = useSetAlias()
  const deleteChannel = useDeleteChannel()
  const createGroup = useCreateGroup()
  const recreateAgent = useRecreateAgent()

  const {
    createOpen, recreateTarget,
    openCreate, closeCreate, openRecreate, closeRecreate,
  } = useAgentSidebarStore()

  const handleRename = useCallback((agentId: string, alias: string) => {
    setAlias.mutate({ agentId, alias }, { onError: (e) => toast.error((e as Error).message) })
  }, [setAlias])

  const handleDeleteChannel = useCallback((id: string) => {
    deleteChannel.mutate(id, {
      onSuccess: () => {
        if (selectedChannelId === id) openChannel(GLOBAL_CHANNEL_ID)
        toast.success('Deleted')
      },
      onError: (e) => toast.error((e as Error).message),
    })
  }, [deleteChannel, selectedChannelId, openChannel])

  const handleCreate = useCallback((input: { title: string; memberIds: string[]; policy: Partial<ChannelPolicy>; media?: { mode: 'voice' | 'video'; enabled: boolean }; private?: boolean }) => {
    createGroup.mutate(input, {
      onSuccess: (ch) => {
        closeCreate()
        // WS5 (D-VOICE-34) — a room opens straight into media mode (transcript + aside), targeting the
        // channel's first agent member; a plain channel opens normally.
        if (input.media) openMedia(ch.id, input.media.mode, ch.members.find((m) => m.kind === 'agent')?.id)
        else openChannel(ch.id)
        toast.success(`Created ${input.media ? input.media.mode + ' room' : (ch.private ? '🔒 #' : '#') + ch.title}`)
      },
      onError: (e) => toast.error(`Create failed: ${(e as Error).message}`),
    })
  }, [createGroup, closeCreate, openChannel, openMedia])

  const confirmRecreate = useCallback((opts: { freshConversation: boolean; wipeMemory: boolean }) => {
    if (!recreateTarget) return
    const persona = getPersonaForAgent(fleet, recreateTarget)
    const personaName = typeof (persona as { name?: unknown } | undefined)?.name === 'string'
      ? ((persona as { name?: string }).name as string)
      : undefined
    recreateAgent.mutate(
      {
        agentId: recreateTarget,
        freshConversation: opts.freshConversation,
        wipeMemory: opts.wipeMemory,
        purgeChat: opts.wipeMemory, // "wipe everything" also clears chat history
        persona: persona as Record<string, unknown> | undefined,
        model: getModelForAgent(fleet, recreateTarget, DEFAULT_MODEL),
        name: personaName,
      },
      {
        onSuccess: () => { closeRecreate(); toast.success('Recreating from latest image…') },
        onError: (e) => {
          // FLEET_DORMANT (HTTP 412): no LLM provider bound for this workspace, so a fleet
          // agent can't be (re)created. AI providers now live in-app (Manage → AI Providers)
          // — surface a one-click action so the user doesn't dead-end on the toast.
          if (e instanceof ApiError && e.code === 'FLEET_DORMANT') {
            toast.error(e.message, {
              action: {
                label: 'Connect a provider',
                onClick: () => navigate(`/workspaces/${wsId}/manage/providers?suggest=llm`),
              },
              duration: 10000,
            })
            return
          }
          toast.error(`Recreate failed: ${(e as Error).message}`)
        },
      }
    )
  }, [recreateAgent, recreateTarget, fleet, closeRecreate, navigate, wsId])

  return (
    <>
      <ChannelSidebar
        channels={channels}
        agents={agents}
        selectedChannelId={selectedChannelId}
        onSelect={openChannel}
        onNewGroup={openCreate}
        onRenameAgent={handleRename}
        onDelete={handleDeleteChannel}
        onRecreate={openRecreate}
      />
      {createOpen && (
        <CreateGroupDialog
          agents={agents}
          creating={createGroup.isPending}
          onClose={closeCreate}
          onCreate={handleCreate}
          defaultMemberIds={oracleId ? [oracleId] : []}
        />
      )}
      {recreateTarget && (
        <RecreateAgentDialog
          agentLabel={labelOf(recreateTarget)}
          recreating={recreateAgent.isPending}
          onClose={closeRecreate}
          onConfirm={confirmRecreate}
        />
      )}
    </>
  )
}
