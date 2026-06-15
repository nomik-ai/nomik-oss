import { useMemo } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { recallChatLocation } from '@/shared/lib/lastChatLocation'

// NO view transition on chat-content navigations (channel/message/thread/media
// switches). `{ viewTransition: true }` makes React Router call
// document.startViewTransition + flushSync-commit the new route SYNCHRONOUSLY so
// the API can snapshot it. Because the whole transcript pane carries
// `view-transition-name: app-main` (WorkspaceShell), every switch rasterized the
// entire (heavy, virtualized) message pane into old/new snapshots AND forced a
// blocking synchronous render of the next channel before the click returned, then
// cross-faded a frozen pane for 180ms — i.e. "very slow + the active pill blinks
// and slides + it takes forever to see the new channel". Channel switches are the
// hot path (cache is warm via hover-prefetch + keepPreviousData) and must be
// instant, so they navigate WITHOUT a transition. Cross-SURFACE moves
// (chat↔board↔terminal↔files, via SurfaceList) keep the cross-fade — those are
// rare and the morph communicates a context change.

// The ONE place the non-chat views are translated to their first-class paths. Real channels
// (#global, groups, dm.*) live under /c/<id>; board/approvals/events/threads/agents/profile/trace/me
// have clean top-level paths. Callers keep passing a single id (incl. the legacy "agent.<id>",
// "trace.<id>", "board.<channel>" slugs the sidebar/palette still emit), so nothing else changes.
function pathForTarget(id: string): string {
  if (id === 'board') return 'board'
  if (id.startsWith('board.')) return `board/${id.slice('board.'.length)}`
  if (id === 'approvals') return 'approvals'
  if (id === 'events') return 'events'
  if (id === 'threads') return 'threads'
  if (id === 'agents') return 'agents'
  if (id.startsWith('agent.')) return `agents/${id.slice('agent.'.length)}`
  if (id.startsWith('trace.')) return `agents/${id.slice('trace.'.length)}/trace`
  if (id === 'me') return 'me'
  return `c/${id}`
}

export function useChannelNavigation() {
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const { wsId = '' } = useParams()

  return useMemo(() => ({
    // Routes to the clean path for a view slug, or /c/<id> for a real channel. Name kept (every
    // caller passes "a channel or view to open") so the sidebar/palette/message-rows are untouched.
    openChannel: (channelId: string) => navigate(ws(pathForTarget(channelId))),
    // WS5 voice — open a channel as a live voice/video room: same /c/<id> URL, with
    // ?media=voice|video (the chat layout renders VoiceRoomAside beside the transcript)
    // and ?agentId naming the agent that answers in the room (D-VOICE-33/34).
    openMedia: (channelId: string, mode: 'voice' | 'video', agentId?: string) => {
      const q = new URLSearchParams({ media: mode })
      if (agentId) q.set('agentId', agentId)
      navigate(ws(`c/${channelId}?${q.toString()}`))
    },
    openMessage: (channelId: string, messageId: string) => navigate(ws(`c/${channelId}/m/${messageId}`)),
    openThread: (channelId: string, rootId: string) => navigate(ws(`c/${channelId}/t/${rootId}`)),
    // next-UX widget lane — open a message's widget in the docked WidgetPane via
    // ?widget=<messageId> (same channel URL, query param like ?media — survives
    // channel switches, no route collision with /t/:rootId). To close, the caller
    // reuses openChannel(channelId) — the same idiom closeThread uses.
    openWidget: (channelId: string, messageId: string) => {
      const q = new URLSearchParams({ widget: messageId })
      navigate(ws(`c/${channelId}?${q.toString()}`))
    },
    // Exit any non-chat surface back to the channel you were last on — board/approvals/terminal/files/
    // workflows and the "Chat" tab all use this. Falls back to #global on a fresh session / deep-link.
    returnToChat: () => navigate(recallChatLocation(wsId) ?? ws('c/global')),
  }), [navigate, ws, wsId])
}
