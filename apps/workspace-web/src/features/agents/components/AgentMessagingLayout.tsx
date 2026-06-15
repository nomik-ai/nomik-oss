import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
// Self-healing lazy: a stale tab whose hashed chunk a newer deploy deleted
// auto-reloads once instead of hitting the ErrorBoundary. See lazyWithReload.ts.
import { lazyWithReload as lazy } from '@/shared/lib/lazyWithReload'
import { useLocation, useParams, useSearchParams } from 'react-router'
import { Activity, LayoutGrid, Phone, StopCircle, Video } from 'lucide-react'
import { Button, Icon, TooltipHint } from '@nomik/ui'
import { GLOBAL_CHANNEL_ID, dmChannelId } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { useWorkspaceMembers } from '../hooks/useWorkspaceMembers'
import { useFleetRoster } from '@/features/sessions/agentCatalog'
import { useGlobalKeymap } from '@/shared/hooks/useGlobalKeymap'
import { useDocumentTitle } from '@/shared/hooks/useDocumentTitle'
import { useAgents, useChannels, useChannelMessages, useChannelHistory } from '../hooks/useAgentMessaging'
import { useChannelStream } from '../hooks/useChannelStream'
import { useChannelWidgetLiveness } from '../hooks/useChannelWidgetLiveness'
import { useConnectorActivationSync } from '@/features/connectors/hooks/useConnectorActivationSync'
import { useChannelListRealtime } from '../hooks/useChannelListRealtime'
import { useEventStream } from '../hooks/useEventStream'
import { useSharedBoard } from '../hooks/boardContext'
import { useThreads } from '../hooks/useThreads'
import { ShortcutsOverlay } from '@/features/help/components/ShortcutsOverlay'
import { useAgentIdentity } from '../hooks/useAgentIdentity'
import { useChannelActions } from '../hooks/useChannelActions'
import { useChannelNavigation } from '../hooks/useChannelNavigation'
import { useOperatorNotifications } from '../hooks/useOperatorNotifications'
import { useUnifiedApprovals } from '../hooks/useApprovals'
import { useAgentSidebarStore } from '../stores/agentSidebarStore'
import { hydrateDrafts } from '../hooks/useDraft'
import { rememberChatLocation } from '@/shared/lib/lastChatLocation'
import { setWorkspaceAgentLabels } from '@/features/workspace/stores/workspacePanelStore'
import { GlobalChannelSidebar } from './GlobalChannelSidebar'
import { ChannelFeed } from './ChannelFeed'
import type { MentionCandidate } from './MentionComposer'
import { ThreadPane } from './ThreadPane'
import { WidgetPane } from './WidgetPane'
import type { BlockKitDoc } from '@nomik/widgets/types'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
// Wave C / C1 — lazy-load every secondary view so the chat path (`/c/<chan>`)
// stays the minimum bundle. Each view is mutually exclusive at render time (the
// isApprovals/isThreads/… branches below), so a single Suspense boundary covers
// them all. Voice + DM-role panes are conditional inline surfaces — also lazy.
const ApprovalsView = lazy(() => import('./ApprovalsView').then((m) => ({ default: m.ApprovalsView })))
const GrantsView = lazy(() => import('./GrantsView').then((m) => ({ default: m.GrantsView })))
const ThreadsView = lazy(() => import('./ThreadsView').then((m) => ({ default: m.ThreadsView })))
const BoardView = lazy(() => import('./BoardView').then((m) => ({ default: m.BoardView })))
const AgentsFleet = lazy(() => import('./AgentsFleet').then((m) => ({ default: m.AgentsFleet })))
const EventConsole = lazy(() => import('./EventConsole').then((m) => ({ default: m.EventConsole })))
const AgentDashboard = lazy(() => import('./AgentDashboard').then((m) => ({ default: m.AgentDashboard })))
const MemberContextHome = lazy(() => import('@/features/member-context/components/MemberContextHome').then((m) => ({ default: m.MemberContextHome })))
const DmRoleCardPane = lazy(() => import('./DmRoleCardPane').then((m) => ({ default: m.DmRoleCardPane })))
const VoiceRoomAside = lazy(() => import('@/features/voice/components/VoiceRoomAside').then((m) => ({ default: m.VoiceRoomAside })))
import type { ChannelSummary } from '../types'

function useChannelSlotKeymap(slot: number, channels: readonly ChannelSummary[], openChannel: (id: string) => void): void {
  const channel = channels[slot - 1]
  useGlobalKeymap({
    combo: `mod+${slot}`,
    label: channel ? `Go to ${channel.title}` : `Channel slot ${slot}`,
    handler: () => { if (channel) openChannel(channel.id) },
    enabled: !!channel,
  })
}

// Which surface this mount renders. Each maps 1:1 to a first-class route (see App.tsx).
// PERSISTENT-SHELL: the route tree mounts AgentMessagingLayout ONCE as a layout
// route for every messaging-surface URL (chat / board / approvals / threads /
// fleet / profile / trace / events / me); the view is derived from the URL here
// so the layout (+ its WSs, scroll state, command palette, sidebar, board
// subscription) survives every intra-surface navigation. The old per-route
// `view` prop is gone — every consumer reads `view` from the URL.
export type MessagingView = 'chat' | 'board' | 'approvals' | 'grants' | 'events' | 'threads' | 'fleet' | 'profile' | 'trace' | 'me'

// Order matters — agents/:id/trace must beat agents/:id which must beat agents.
function deriveView(pathname: string): MessagingView {
  if (/\/workspaces\/[^/]+\/agents\/[^/]+\/trace(\/|$)/.test(pathname)) return 'trace'
  if (/\/workspaces\/[^/]+\/agents\/[^/]+(\/|$)/.test(pathname)) return 'profile'
  if (/\/workspaces\/[^/]+\/agents(\/|$)/.test(pathname)) return 'fleet'
  if (/\/workspaces\/[^/]+\/board(\/|$)/.test(pathname)) return 'board'
  if (/\/workspaces\/[^/]+\/approvals(\/|$)/.test(pathname)) return 'approvals'
  if (/\/workspaces\/[^/]+\/grants(\/|$)/.test(pathname)) return 'grants'
  if (/\/workspaces\/[^/]+\/events(\/|$)/.test(pathname)) return 'events'
  if (/\/workspaces\/[^/]+\/threads(\/|$)/.test(pathname)) return 'threads'
  if (/\/workspaces\/[^/]+\/me(\/|$)/.test(pathname)) return 'me'
  return 'chat'
}

export function AgentMessagingLayout() {
  const { wsId, channelId: rawRouteChannelId, messageId: focusMessageId, rootId: threadRootId, agentId, scopeId } =
    useParams<{ wsId: string; channelId: string; messageId: string; rootId: string; agentId: string; scopeId: string }>()
  // Canonical channel id is the BARE form (`grp.<uuid>`, `global`, `dm.<a>.<b>`); the `channel.`
  // prefix is a NATS routing artifact that callers (e.g. mcp-agent-server's `ask_user`
  // channelId) sometimes leak into a generated link. Strip at the router boundary so a typoed
  // /c/channel.grp.<id>/ URL still resolves instead of 404'ing the entire layout.
  const routeChannelId = rawRouteChannelId?.startsWith('channel.')
    ? rawRouteChannelId.slice('channel.'.length)
    : rawRouteChannelId
  const location = useLocation()
  // Embed surface (BROWSER-EXTENSION-RELAY §14): /workspaces/:wsId/embed/chat/:channelId renders the
  // SAME chat with all its wiring, but chrome-free, so the Bridge overlay can frame just the chat.
  const isEmbed = location.pathname.includes('/embed/chat/')
  const view = useMemo(() => deriveView(location.pathname), [location.pathname])
  const selectedChannelId =
    view === 'chat' ? (routeChannelId ?? GLOBAL_CHANNEL_ID)
    : view === 'board' ? (scopeId ? `board.${scopeId}` : 'board')
    : view === 'profile' ? `agent.${agentId}`
    : view === 'trace' ? `trace.${agentId}`
    : view === 'fleet' ? 'agents'
    : view // 'approvals' | 'events' | 'threads' | 'me'
  // WS5 voice — a chat channel becomes a live voice/video room when its URL carries
  // ?media=voice|video (D-VOICE-33: the room is an aside view of the channel, not a
  // separate page). ?agentId names the agent that answers in the room. Only the chat
  // surface can host media; the virtual views (board/trace/…) never do.
  const [searchParams] = useSearchParams()
  const mediaParam = searchParams.get('media')
  const mediaMode = view === 'chat' && (mediaParam === 'voice' || mediaParam === 'video') ? mediaParam : null
  const mediaAgentId = searchParams.get('agentId') ?? undefined
  // next-UX widget lane — ?widget=<messageId> opens that message's widget in the docked
  // WidgetPane (chat surface only, like ?media). The doc is resolved from the loaded
  // transcript below; the right pane shows thread OR widget, never both.
  const widgetParam = view === 'chat' ? searchParams.get('widget') : null
  const nav = useChannelNavigation()
  const openChannel = nav.openChannel
  const openMedia = nav.openMedia
  const returnToChat = nav.returnToChat
  const openMessage = nav.openMessage
  const openThreadIn = nav.openThread
  const openThread = useCallback((rootId: string) => nav.openThread(selectedChannelId, rootId), [nav, selectedChannelId])
  const closeThread = useCallback(() => nav.openChannel(selectedChannelId), [nav, selectedChannelId])
  const openWidget = useCallback((messageId: string) => nav.openWidget(selectedChannelId, messageId), [nav, selectedChannelId])
  // Close = back to the bare channel (drops ?widget) — the same idiom as closeThread.
  const closeWidget = useCallback(() => nav.openChannel(selectedChannelId), [nav, selectedChannelId])
  // Sidebar dialog state (create-group, recreate-agent) lives in the
  // agentSidebarStore now — GlobalChannelSidebar renders the dialogs from
  // there, and components outside the sidebar (e.g. AgentDashboard's
  // recreate button on a profile view) trigger them via the store.
  const openRecreate = useAgentSidebarStore((s) => s.openRecreate)
  // Mobile sidebar drawer is owned by WorkspaceShell; no local state needed.
  // The ⌘K command palette now lives in WorkspaceShell (Lane C ask C3).
  const [helpOpen, setHelpOpen] = useState(false)
  useGlobalKeymap({ combo: 'shift+/', label: 'Show keyboard shortcuts', handler: () => setHelpOpen(true) })

  // Non-chat views render dedicated panels (not a real channel). They now have first-class routes
  // (/board/<scopeId>, /agents/<id>, …); `selectedChannelId` above is synthesized from the route so
  // these string checks stay unchanged. The shell hosts only the channel-SCOPED interactive board
  // (`board.<channelId>`, from a channel header's Board button); bare /board is the read-model
  // BoardPage surface (App.tsx), so the `'board'` aggregate branch never matches via routing.
  const boardScope = selectedChannelId.startsWith('board.') ? selectedChannelId.slice('board.'.length) : undefined
  const isBoard = selectedChannelId === 'board' || !!boardScope
  const isEvents = selectedChannelId === 'events'
  const isThreads = selectedChannelId === 'threads'
  const traceAgentId = selectedChannelId.startsWith('trace.') ? selectedChannelId.slice('trace.'.length) : undefined
  const isTrace = isEvents || !!traceAgentId
  const profileAgentId = selectedChannelId.startsWith('agent.') ? selectedChannelId.slice('agent.'.length) : undefined
  const isProfile = !!profileAgentId
  const isFleet = selectedChannelId === 'agents'
  // Operator's own profile — virtual channel `me`. Same shape as an agent
  // profile (/c/agent.<id>), but pointed at the human running this session.
  const isMe = selectedChannelId === 'me'
  // ACTION-APPROVAL-GATE.md P5 — the connector-gate decision log (read-only).
  const isApprovals = selectedChannelId === 'approvals'
  // APPROVAL-FLOW-REDESIGN v0.4 — "Granted permissions" panel listing
  // active standing grants with a Revoke button per row. Wired to the
  // workspaces-api GET /grants + POST /grants/:id/revoke endpoints.
  const isGrants = selectedChannelId === 'grants'
  const isVirtual = isBoard || isTrace || isThreads || isProfile || isFleet || isMe || isApprovals || isGrants
  const isThreadOpen = !!threadRootId && !isVirtual

  useGlobalKeymap({
    combo: 'escape',
    scope: 'thread',
    label: 'Close thread',
    handler: closeThread,
    enabled: isThreadOpen,
  })

  // Pull any drafts saved on another device/session into the local store once on mount.
  useEffect(() => { hydrateDrafts() }, [])

  // Idle-prefetch the chunks most likely to be opened next so the first click
  // is instant (chunk already in the module cache, Suspense never shows its
  // fallback). SurfaceList also fires these on hover/focus (audit P0.2) — this
  // is the keyboard-nav + touch safety net. Conditional chunks
  // (VoiceRoomAside, DmRoleCardPane, EventConsole) are NOT prefetched — they
  // load only when the operator actually needs them.
  useEffect(() => {
    const win = window as typeof window & { requestIdleCallback?: (cb: () => void) => void }
    const idle = win.requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 1))
    idle(() => {
      void import('./BoardView')
      void import('./ApprovalsView')
      void import('./AgentDashboard')
    })
  }, [])

  // Remember the channel you're actually on (incl. any open message/thread) so every non-chat surface
  // — and the "Chat" tab — can return here instead of dumping you in #global. Virtual views
  // (board/approvals/trace/profile/…) are NOT chat, so they don't overwrite the remembered location.
  useEffect(() => {
    if (!isVirtual && wsId) rememberChatLocation(wsId, location.pathname)
  }, [isVirtual, wsId, location.pathname])

  const { data: agents = [] } = useAgents()
  const { data: channels = [] } = useChannels()
  // Live sidebar unread: patches the ['channels'] cache from the always-open events firehose so the
  // unread dot/badge is real-time instead of waiting for the safety-net poll. Zero new connection.
  useChannelListRealtime()

  // ⌘1..9 — switch to the Nth channel in the API's order. The hook is
  // called 9 times unconditionally; each slot's `enabled` flag tracks
  // its own array index so disabled slots fall through to the browser
  // default instead of preventDefault'ing on nothing.
  useChannelSlotKeymap(1, channels, openChannel)
  useChannelSlotKeymap(2, channels, openChannel)
  useChannelSlotKeymap(3, channels, openChannel)
  useChannelSlotKeymap(4, channels, openChannel)
  useChannelSlotKeymap(5, channels, openChannel)
  useChannelSlotKeymap(6, channels, openChannel)
  useChannelSlotKeymap(7, channels, openChannel)
  useChannelSlotKeymap(8, channels, openChannel)
  useChannelSlotKeymap(9, channels, openChannel)

  const { data: messages = [], isLoading, isPlaceholderData: messagesPlaceholder } = useChannelMessages(isVirtual ? null : selectedChannelId)
  // "Settled" = we're showing THIS channel's own data, not react-query's keepPreviousData placeholder
  // (the previous channel's page). It deliberately does NOT wait for `!isFetching`: a BACKGROUND
  // refetch (revisit past staleTime, or the 30s safety poll) keeps the cached messages on screen, so
  // gating on it would HIDE the already-loaded transcript on every revisit — the "full reload on
  // switch" feel. Cached data shows instantly; the refetch updates in place.
  const messagesSettled = !messagesPlaceholder
  // Resolve the ?widget target from the loaded transcript (the renderer re-validates the
  // raw doc). Cold deep-link to an unpaged message → no doc → pane stays closed (graceful).
  const widgetDoc = useMemo(() => {
    if (!widgetParam) return null
    const m = messages.find((msg) => msg.id === widgetParam)
    return m && 'widget' in m ? ((m.widget as BlockKitDoc | undefined) ?? null) : null
  }, [widgetParam, messages])
  // W-5 — living-widget liveness: overlay agent-authored widget updates onto the channel cache by id
  // (in-session via the events-WS `kind:'widget'` push, on-load via GET /widgets/:id hydrate). Both
  // the inline row and the WidgetPane resolve from `messages`, so this keeps them live + reload-correct.
  useChannelWidgetLiveness(isVirtual ? null : selectedChannelId, messages)
  // Connector Plane — reconcile in-chat connect cards against the source of truth (the workspace
  // bindings query): OAuth-popup hand-shake + a bounded poll-while-connecting flip a `card.connect`
  // to 'connected' the moment its binding goes active, with no agent / widget-KV dependency.
  useConnectorActivationSync()
  const history = useChannelHistory(isVirtual ? null : selectedChannelId)
  const { connected } = useChannelStream(isVirtual ? null : selectedChannelId)
  const eventStream = useEventStream(isTrace, traceAgentId)
  const board = useSharedBoard()
  const threadsQuery = useThreads()

  const { data: members = [] } = useWorkspaceMembers()
  const channel = useMemo(() => {
    const found = channels.find((c) => c.id === selectedChannelId)
    if (found) return found
    // Operator↔operator DMs aren't enumerated by the backend channel list (it lists agent DMs only),
    // so synthesize one for a `dm.<me>.<peer>` id when the peer is a known human member — mirrors the
    // sidebar entry so the composer + transcript render. Guarded on a human peer so we never fake an
    // agent DM that simply hasn't loaded into `channels` yet.
    const me = getOperatorId()
    if (selectedChannelId.startsWith('dm.')) {
      const parts = selectedChannelId.slice('dm.'.length).split('.')
      const peerId = parts.length === 2 && parts.includes(me) ? parts.find((p) => p !== me) : undefined
      const peer = peerId ? members.find((m) => m.userId === peerId) : undefined
      if (peerId && peer?.type === 'human') {
        const title = peer.displayName?.trim() || (peer.email ? peer.email.split('@')[0] : peerId.slice(0, 8))
        return {
          id: selectedChannelId,
          kind: 'dm',
          title,
          members: [{ id: me, kind: 'human' }, { id: peerId, kind: 'human' }],
          policy: { trigger: 'all', maxFanout: 0, allowAgentCascade: false },
          createdAt: new Date(0).toISOString(),
          createdBy: 'system',
          memberCount: 2,
        } as ChannelSummary
      }
    }
    return undefined
  }, [channels, selectedChannelId, members])
  const { nameFor, labelOf, statusOf } = useAgentIdentity(agents)

  // Share id→alias labels with the workspace IDE's scope switcher (so it shows names, not raw ids).
  useEffect(() => {
    setWorkspaceAgentLabels(Object.fromEntries(agents.map((a) => [a.id, labelOf(a.id)])))
  }, [agents, labelOf])

  const actions = useChannelActions({ selectedChannelId, channel, isBoard, boardScope })

  // Stable id→label list for BoardView's task editor — without this, a fresh
  // array literal on every render defeats BoardView's memo and re-runs its
  // 6 useMemos + 5-column × tasks render on every roster poll (4s).
  const agentOptions = useMemo(
    () => agents.map((a) => ({ id: a.id, label: labelOf(a.id) })),
    [agents, labelOf],
  )

  // Scoped board data: when viewing board.<channelId>, narrow every board entity (tasks/
  // workflows/floors all carry a channelId) to that channel. The aggregate board passes through.
  // Approvals are no longer a board surface — they live on the Approvals view — so they're not
  // scoped here.
  const boardData = useMemo(() => {
    if (!boardScope) return board
    return {
      ...board,
      tasks: board.tasks.filter((t) => t.channelId === boardScope),
      workflows: board.workflows.filter((w) => w.channelId === boardScope),
      floors: Object.fromEntries(Object.entries(board.floors).filter(([cid]) => cid === boardScope)),
    }
  }, [board, boardScope])
  const boardScopeLabel = useMemo(
    () => (boardScope ? channels.find((c) => c.id === boardScope)?.title ?? boardScope : undefined),
    [channels, boardScope],
  )
  // Called for its side effects only — inbox poll + cross-channel mention toasts.
  // Approval surfaces (nav dot, composer dock, Approvals view) read the unified
  // source directly now, so the dock no longer needs board-derived approvals here.
  useOperatorNotifications({
    agents, board, selectedChannelId, onOpenChannel: openChannel,
  })

  // Browser tab title acts as the native-app unread badge: the pending-
  // approvals count is the load-bearing signal (the operator only really
  // cares when something needs them), with the current channel as the
  // suffix so background-tab scanning gives location AND attention state.
  // Reads the SAME unified count as the nav badge, so the two never disagree.
  const { pendingCount: totalPendingApprovals } = useUnifiedApprovals()
  useDocumentTitle(
    totalPendingApprovals > 0 && `(${totalPendingApprovals})`,
    'Nomik',
    channel?.title && `#${channel.title}`,
  )

  const anyWorking = useMemo(() => agents.some((a) => a.status === 'working'), [agents])
  const agentMembers = useMemo(() => (channel?.members ?? []).filter((m) => m.kind === 'agent'), [channel])
  // MENTIONS-PROTOCOL D-MEN-6 — the @-picker offers the channel's agent members AND the reserved
  // tokens (Slack/Discord parity + @you for the operator + @nomik for the oracle reflex). Tokens
  // emit themselves verbatim as the `mentions` array entry; the server expands them to concrete
  // refs before publication (D-MEN-11).
  //
  // Dedup by lowercase label — if Nomik is a workspace member its row was rendering twice
  // (once from agentMembers, once from the reserved-token row below). Members win (first push),
  // reserved tokens fill in only the slots no member already occupies.
  const mentionCandidates = useMemo(() => {
    const seen = new Set<string>()
    const out: MentionCandidate[] = []
    const push = (c: MentionCandidate) => {
      const key = c.label.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      out.push(c)
    }
    for (const m of agentMembers) push({ id: m.id, label: nameFor(m.id) ?? m.id.slice(0, 8) })
    // Reserved token for the oracle reflex (D-WAR-1). Renamed in the picker from `oracle`
    // (which collided with the actual Oracle agent's alias) to `oracle`; server resolves
    // both `@nomik` and `@oracle` to the same agent (back-compat — see mentions.ts).
    push({ id: 'oracle', label: 'oracle' })
    // @channel = every AGENT member of this channel. `@all` and `@here` are server-side
    // synonyms (same fall-through case in mentions.ts) — kept resolvable for users who type
    // them from Slack/Discord muscle memory, but hidden from the picker to avoid 3 rows
    // that all do the same thing.
    push({ id: 'channel', label: 'channel' })
    push({ id: 'everyone', label: 'everyone' })
    push({ id: 'humans', label: 'humans' })
    push({ id: 'you', label: 'you' })
    return out
  }, [agentMembers, nameFor])

  // The channel-activity subscription + its high-frequency streaming tick (liveTick/structVersion) now
  // live INSIDE <ChannelFeed> (rendered below) rather than here — so a streamed reply re-renders only
  // the feed, never this 641-line layout (HIGH-1). It's ONE channel-scoped WS that multiplexes every
  // member's events server-side; ChannelFeed passes `[]` for the legacy per-agent arg.

  // Clicking an agent (name, @mention, or avatar) opens their PROFILE (Slack-style). DMs are reached
  // from the sidebar DM list or the "Message" button on the profile.
  const onNavigateAgent = useCallback((agentId: string) => {
    if (agentId === getOperatorId()) return // @operator is you — no profile
    openChannel(`agent.${agentId}`)
  }, [openChannel])
  const openAgentTrace = useCallback((id: string) => openChannel(`trace.${id}`), [openChannel])
  const openAgentProfile = useCallback((id: string) => openChannel(`agent.${id}`), [openChannel])
  const openDm = useCallback((id: string) => openChannel(dmChannelId(id, getOperatorId())), [openChannel])
  const openMessageInChannel = useCallback((mid: string) => openMessage(selectedChannelId, mid), [openMessage, selectedChannelId])

  // WS7 roster — workspace's fleet from agents-api (the static JSON is gone).
  // persona.name powers @-mention resolution for agents not yet streaming
  // (offline rows still need to be addressable by their badge name).
  const fleet = useFleetRoster()

  // Resolve an @token (alias or id-prefix) against the full roster, so @mentions in any
  // message body link to that agent's DM — even if it isn't a member of this channel.
  const resolveMention = useCallback((token: string): string | null => {
    const t = token.toLowerCase()
    if (t === 'you') return getOperatorId() // @you = the human (recognized, not navigable)
    const hit = agents.find((a) => {
      if ((a.alias ?? '').toLowerCase() === t) return true
      const persona = fleet.byId.get(a.id)?.persona as { name?: unknown } | undefined
      if (typeof persona?.name === 'string' && persona.name.toLowerCase() === t) return true
      return t.length >= 4 && a.id.toLowerCase().startsWith(t)
    })
    return hit?.id ?? null
  }, [agents, fleet.byId])

  // Resolve a #token against the channel list (by title, case-insensitive, or exact id) so #general
  // and friends link to that channel from any message body — even if it isn't the current one.
  const resolveChannel = useCallback((token: string): string | null => {
    const t = token.toLowerCase()
    const hit = channels.find((c) => c.title.toLowerCase() === t || c.id.toLowerCase() === t)
    return hit?.id ?? null
  }, [channels])

  // A human label for a channel id (for the Threads inbox rows): channel title, or the DM peer's name.
  const channelLabelOf = useCallback((cid: string): string => {
    const ch = channels.find((c) => c.id === cid)
    if (ch) return ch.title
    if (cid.startsWith('dm.')) {
      const peer = cid.slice('dm.'.length).split('.').find((p) => p !== getOperatorId())
      return peer ? labelOf(peer) : cid
    }
    return cid
  }, [channels, labelOf])

  // Board + Approvals are persistent peer destinations rendered by SurfaceList (so they show on every
  // surface, not just chat). Their live badges read the shared board / connector-approvals counts.

  // Right-side global action — interrupt every working agent. Only present when something's running.
  const stopAllAction = anyWorking ? (
    <TooltipHint label="Interrupt every working agent">
      <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={actions.handleCancelAll} aria-label="Stop all working agents">
        <Icon icon={StopCircle} className="mr-1" /> Stop all
      </Button>
    </TooltipHint>
  ) : null

  // Channel-scoped Board link — sits in the channel header and opens board.<channelId>, which
  // filters the same board surface to this channel. Only meaningful inside a real channel.
  const channelBoardAction = channel ? (
    <TooltipHint label={`Board for #${channel.title} — this channel's tasks`}>
      <Button
        variant="ghost"
        size="sm"
        className="h-7"
        onClick={() => openChannel(`board.${channel.id}`)}
      >
        <Icon icon={LayoutGrid} className="mr-1" /> Board
      </Button>
    </TooltipHint>
  ) : null

  // WS5 voice — "Start voice/video" in the channel header turns this channel into a live
  // media room (D-VOICE-33: same channel, ?media toggle, room rendered as an aside beside
  // the transcript). The room's responding agent is the channel's first agent member
  // (D-VOICE-34). Hidden once media is already on (the aside owns the leave control) and on
  // member-less channels (no one to answer). Combined with the board action into headerActions.
  const mediaResponderId = agentMembers[0]?.id
  const channelMediaActions = channel && !mediaMode && mediaResponderId ? (
    <>
      <TooltipHint label="Start a voice room in this channel">
        <Button variant="ghost" size="sm" className="h-7" onClick={() => openMedia(channel.id, 'voice', mediaResponderId)} aria-label="Start voice room">
          <Icon icon={Phone} className="mr-1" /> Voice
        </Button>
      </TooltipHint>
      <TooltipHint label="Start a video room in this channel">
        <Button variant="ghost" size="sm" className="h-7" onClick={() => openMedia(channel.id, 'video', mediaResponderId)} aria-label="Start video room">
          <Icon icon={Video} className="mr-1" /> Video
        </Button>
      </TooltipHint>
    </>
  ) : null

  const channelHeaderActions = (channelMediaActions || channelBoardAction) ? (
    <>{channelMediaActions}{channelBoardAction}</>
  ) : null

  return (
    <WorkspaceShell subpath={`c/${GLOBAL_CHANNEL_ID}`} actions={stopAllAction} embed={isEmbed}>
      {/* SHELL-AND-NAVIGATION.md v1.1 §2.E (D4 fix) — the channel list is Chat's CONTEXTUAL nav
          (L2): its own full-height column + scroll, no longer stacked under the surface menu. The
          shell sidebar now shows ONLY the surface rail (L1), so the project menu and the channel
          list never blur into one column again. */}
      <div className="flex-1 flex min-h-0">
        {!isEmbed && (
          <aside className="w-60 shrink-0 flex flex-col min-h-0 border-r border-border bg-sidebar [view-transition-name:channel-pane]">
            <GlobalChannelSidebar />
          </aside>
        )}
        <div className="flex-1 flex min-h-0 relative">

        {/* Wave C / C1 — every secondary view (Board/Approvals/Threads/Fleet/
            Profile/Trace/Events/Me) and the DM RoleCard + Voice room are lazy
            (see imports above). One Suspense boundary covers all branches; only
            one view renders at a time. Chat path keeps no Suspense flash. */}
        <Suspense fallback={<div className="flex-1 flex items-center justify-center text-xs text-muted-foreground">Loading…</div>}>
        {isApprovals ? (
          <ApprovalsView labelOf={labelOf} channelLabelOf={channelLabelOf} onOpenChannel={openChannel} onClose={returnToChat} className="flex-1" />
        ) : isGrants ? (
          <GrantsView labelOf={labelOf} onClose={returnToChat} className="flex-1" />
        ) : isThreads ? (
          <ThreadsView
            threads={threadsQuery.data ?? []}
            isLoading={threadsQuery.isLoading}
            labelOf={labelOf}
            channelLabelOf={channelLabelOf}
            onOpenThread={openThreadIn}
            className="flex-1"
          />
        ) : isBoard ? (
          <BoardView
            tasks={boardData.tasks}
            workflows={boardData.workflows}
            floors={boardData.floors}
            connected={boardData.connected}
            scopeLabel={boardScopeLabel}
            labelOf={labelOf}
            onStartWorkflow={actions.handleStartWorkflow}
            startingWorkflow={actions.startingWorkflow}
            onOpenChannel={(cid) => openChannel(cid)}
            onUpdateTask={actions.handleUpdateTask}
            onCreateTask={actions.handleCreateTask}
            defaultTaskChannelId={boardScope ?? GLOBAL_CHANNEL_ID}
            allTasks={board.tasks}
            agentOptions={agentOptions}
            onClose={returnToChat}
            className="flex-1"
          />
        ) : isFleet ? (
          <AgentsFleet
            agents={agents}
            labelOf={labelOf}
            statusOf={statusOf}
            onOpenProfile={(id) => openChannel(`agent.${id}`)}
            className="flex-1"
          />
        ) : isMe ? (
          <MemberContextHome />
        ) : isProfile ? (
          <AgentDashboard
            agentId={profileAgentId as string}
            labelOf={labelOf}
            statusOf={statusOf}
            onOpenChannel={(cid) => openChannel(cid)}
            onOpenAgentTrace={(id) => openChannel(`trace.${id}`)}
            onOpenFleet={() => openChannel('agents')}
            onCancel={() => actions.handleCancelAgent(profileAgentId as string)}
            onResume={() => actions.handleControl(profileAgentId as string, 'resume')}
            onRecreate={() => openRecreate(profileAgentId as string)}
            onOpenDm={() => openDm(profileAgentId as string)}
            onPause={() => actions.handlePauseAgent(profileAgentId as string)}
            onWake={() => actions.handleWakeAgent(profileAgentId as string)}
            onStop={() => actions.handleStopAgent(profileAgentId as string)}
            onStart={() => actions.handleStartAgent(profileAgentId as string)}
            tasks={board.tasks}
            approvals={board.approvals}
          />
        ) : isTrace ? (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="h-12 px-4 border-b border-border-highlight-soft flex items-center gap-2 bg-muted/10">
              <Icon icon={Activity} className="text-primary" />
              <span className="font-semibold">{isEvents ? '#events — all activity' : `${labelOf(traceAgentId as string)} · trace`}</span>
              <span className="text-code-xs text-muted-foreground">read-only event stream</span>
              <div className="flex-1" />
            </div>
            <EventConsole
              events={eventStream.events}
              connected={eventStream.connected}
              onClear={eventStream.clear}
              labelOf={labelOf}
              onOpenAgentTrace={(id) => openChannel(`trace.${id}`)}
              onOpenChannel={(cid) => openChannel(cid)}
              className="flex-1"
            />
          </div>
        ) : (
          <div className="flex-1 flex min-h-0">
            <ChannelFeed
              channelId={selectedChannelId}
              channel={channel}
              messages={messages}
              isLoading={isLoading}
              isStalePlaceholder={messagesPlaceholder}
              messagesSettled={messagesSettled}
              connected={connected}
              mentionCandidates={mentionCandidates}
              sending={actions.sending}
              focusMessageId={focusMessageId}
              labelOf={labelOf}
              statusOf={statusOf}
              resolveMention={resolveMention}
              resolveChannel={resolveChannel}
              onNavigateAgent={onNavigateAgent}
              onChannelClick={openChannel}
              onOpenAgentTrace={openAgentTrace}
              onOpenMessage={openMessageInChannel}
              onOpenMessageAt={openMessage}
              onSend={actions.handleSend}
              onToggleQuiet={actions.handleToggleQuiet}
              onAddMembers={actions.handleAddMembers}
              allAgents={agents}
              onDelete={actions.handleDelete}
              onCancelAgent={actions.handleCancelAgent}
              onControl={actions.handleControl}
              onRecreate={openRecreate}
              onReachStart={history.hasMore ? history.loadOlder : undefined}
              loadingOlder={history.loadingOlder}
              onOpenThread={openThread}
              onReplyInThread={openThread}
              onOpenWidget={openWidget}
              activeThreadRootId={isThreadOpen ? threadRootId : undefined}
              onOpenProfile={openAgentProfile}
              headerActions={channelHeaderActions}
            />
            {isThreadOpen ? (
              <ThreadPane
                channelId={selectedChannelId}
                rootId={threadRootId as string}
                channelTitle={
                  // Display fallback: channel.title when loaded; for the
                  // workspace-wide #general channel use the well-known name
                  // 'general' (NEVER the id slug 'global' the URL carries —
                  // 'global' is the internal channel id, not a name a user
                  // should ever see).
                  channel?.title
                    ?? (selectedChannelId === GLOBAL_CHANNEL_ID ? 'general' : selectedChannelId)
                }
                labelOf={labelOf}
                statusOf={statusOf}
                resolveMention={resolveMention}
                resolveChannel={resolveChannel}
                mentionCandidates={mentionCandidates}
                onClose={closeThread}
                onNavigateAgent={onNavigateAgent}
                onChannelClick={openChannel}
                onOpenAgentTrace={openAgentTrace}
                onCancelAgent={actions.handleCancelAgent}
                onControl={actions.handleControl}
              />
            ) : widgetDoc ? (
              // next-UX widget lane — the docked widget panel (mutually exclusive with the
              // thread pane above; thread wins when both are in the URL).
              <WidgetPane doc={widgetDoc} onClose={closeWidget} />
            ) : channel?.kind === 'dm' && !mediaMode ? (
              // First slice of the three-pane layout: DM channels get a
              // RoleCard right pane (agent identity + expertise + status)
              // always visible so the operator can supervise without
              // switching to the agent profile. Hidden below lg breakpoint —
              // mobile keeps the two-pane chat. Suppressed while a media room
              // is open — the voice/video aside owns the right column then.
              <DmRoleCardPane
                channel={channel}
                agents={agents}
                fleetById={fleet.byId}
                labelOf={labelOf}
              />
            ) : null}
            {mediaMode && wsId ? (
              <VoiceRoomAside
                wsId={wsId}
                channelId={selectedChannelId}
                agentId={mediaAgentId}
                mode={mediaMode}
                labelOf={labelOf}
              />
            ) : null}
          </div>
        )}
        </Suspense>
        </div>
      </div>

      {/* CreateGroupDialog + RecreateAgentDialog are rendered by GlobalChannelSidebar (mounted in
          the channel pane above — Chat's L2 nav). State lives in useAgentSidebarStore. */}

      {/* The ⌘K command palette moved UP to WorkspaceShell (Lane C ask C3) so it
          works on every surface — this layout renders inside that shell, so it's
          covered without a local mount (which would double-render the palette). */}

      <ShortcutsOverlay open={helpOpen} onClose={() => setHelpOpen(false)} />
    </WorkspaceShell>
  )
}
