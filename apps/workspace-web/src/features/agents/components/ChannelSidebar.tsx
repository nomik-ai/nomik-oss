import { useState, type ReactNode } from 'react'
import { Hash, Plus, Pencil, Check, X, Globe, GitBranch, Trash2, Activity, Radio, RotateCcw, MessageSquareText, Volume2, Video, Phone, Lock } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { agentLabel, dmChannelId } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { useWorkspaceMembers } from '../hooks/useWorkspaceMembers'
import { Button, cn, Dot, Input, Icon } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { STATUS_DOT } from '@/shared/lib/status'
import { useUnreadCounts } from '../hooks/useUnreadCounts'
import { useConfirm } from '@/shared/hooks/useConfirm'
import { useTotalThreadUnread } from '../hooks/useThreadReads'
import { useThreads } from '../hooks/useThreads'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'
import { useSidebarPrefs, setSectionOrder, toggleSection, setSectionExpanded, orderedSections } from '../hooks/useSidebarPrefs'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { SidebarSection } from './SidebarSection'
import type { AgentSummary, AgentLiveStatus, ChannelSummary } from '../types'

const CANONICAL = ['dms', 'groups', 'threads', 'traces']

// Hard char-cap for sidebar display names. CSS `truncate` only kicks in once
// the row fills its container — we want names clipped earlier so the hover
// action buttons (rename/recreate/delete) never collide with long aliases.
const NAME_CAP = 15

// T5 nav-pill recipe lives in workspace-web/src/index.css as `.nav-pill-active`
// (color-mix on --brand can't be expressed as a Tailwind arbitrary value, so
// the class encodes the bg + inset ring + ink-1 text in one semantic utility).
// All four sidebar row types (DM, group, thread, trace) toggle this class.
const clipName = (s: string) => (s.length > NAME_CAP ? s.slice(0, NAME_CAP - 1) + '…' : s)

interface ChannelSidebarProps {
  channels: ChannelSummary[]
  agents: AgentSummary[]
  selectedChannelId: string
  onSelect: (id: string) => void
  onNewGroup: () => void
  onRenameAgent: (agentId: string, alias: string) => void
  onDelete: (channelId: string) => void
  onRecreate?: (agentId: string) => void
}

export function ChannelSidebar({ channels, agents, selectedChannelId, onSelect, onNewGroup, onRenameAgent, onDelete, onRecreate }: ChannelSidebarProps) {
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const { isUnread, unreadCount } = useUnreadCounts(selectedChannelId)
  const { order, collapsed, expanded } = useSidebarPrefs()
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [overKey, setOverKey] = useState<string | null>(null)
  const threadsQuery = useThreads()
  const threadsUnread = useTotalThreadUnread(threadsQuery.data ?? [])

  // Channel-row trailing badge: the unread COUNT (bg-primary, "9+") when there's unread, otherwise the
  // member count (bg-fill-3). Same render for #general and every group.
  const countBadge = (c: ChannelSummary) => {
    const u = unreadCount(c.id, c.recentActivity)
    return u > 0 ? (
      <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-label-xs font-semibold text-primary-foreground tabular-nums">{u > 9 ? '9+' : u}</span>
    ) : (
      <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-fill-3 px-1.5 text-label-xs font-medium text-sidebar-foreground tabular-nums">{c.memberCount}</span>
    )
  }
  const { data: members = [] } = useWorkspaceMembers()

  // Prefetch a channel's transcript on hover/focus (B5 — `docs/specs/WORKSPACE-WEB-PERFORMANCE.md`).
  // React Query dedupes concurrent prefetches and respects `staleTime` (10s here matches the
  // channel-messages query), so passing-through hovers are cheap. By the time the user actually
  // clicks, the cache is warm → channel switch is instant. `keepPreviousData` from A2 already
  // covers the OLD channel; this covers the NEW one.
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const prefetchChannel = (id: string) => {
    if (!workspaceId) return
    void qc.prefetchQuery({
      queryKey: messagingKeys.channelMessages(workspaceId, id),
      queryFn: async () => {
        const { messages } = await agentMessagingApi.getChannelHistory(id, { limit: 80 })
        return messages
      },
      staleTime: 10_000,
    })
  }

  const meId = getOperatorId()
  const statusOf = (id: string): AgentLiveStatus => agents.find((a) => a.id === id)?.status ?? 'offline'
  const rosterIds = new Set(agents.map((a) => a.id))
  // The DM peer = the member that isn't me. Works for agent DMs (the agent) and human↔human DMs
  // (the other operator) alike — both are 2-member channels.
  const dmPeer = (c: ChannelSummary) => c.members.find((m) => m.id !== meId)?.id ?? ''
  const peerKind = (c: ChannelSummary) => c.members.find((m) => m.id !== meId)?.kind

  const global = channels.find((c) => c.kind === 'global')
  const agentDms = channels.filter((c) => c.kind === 'dm' && c.members.some((m) => m.id === meId))

  // Other human operators → synthesized DM entries. The runtime serves no operator↔operator DM in
  // the channel list (it only enumerates agent DMs), so we build them from the workspace members:
  // id mirrors the backend `dmChannelId` and is keyed by auth.users.id (the runtime's human id, =
  // getOperatorId()). Opening one starts a real human↔human DM (no agent responder).
  const peerDms: ChannelSummary[] = members
    .filter((m) => m.type === 'human' && m.userId && m.userId !== meId)
    .map((m) => {
      const peerId = m.userId as string
      const title = m.displayName?.trim() || (m.email ? m.email.split('@')[0] : peerId.slice(0, 8))
      return {
        id: dmChannelId(meId, peerId),
        kind: 'dm' as const,
        title,
        members: [{ id: meId, kind: 'human' as const }, { id: peerId, kind: 'human' as const }],
        policy: { trigger: 'all' as const, maxFanout: 0, allowAgentCascade: false },
        createdAt: new Date(0).toISOString(),
        createdBy: 'system',
        memberCount: 2,
      }
    })
    .sort((a, b) => a.title.localeCompare(b.title))

  // People before bots, then agent DMs online-first (offline fold into "show N more").
  const dms = [
    ...peerDms,
    ...agentDms.filter((c) => statusOf(dmPeer(c)) !== 'offline'),
    ...agentDms.filter((c) => statusOf(dmPeer(c)) === 'offline'),
  ]
  const threads = channels.filter((c) => c.kind === 'dm' && !c.members.some((m) => m.id === getOperatorId()) && c.members.every((m) => rosterIds.has(m.id)))
  const groups = channels.filter((c) => c.kind === 'group')

  // `[content-visibility:auto]` lets the browser skip layout + paint for offscreen
  // rows when a workspace has many channels; `[contain-intrinsic-size:auto_28px]`
  // gives the scrollbar a stable height before measurement so scroll thumb
  // doesn't jump as rows render.
  const rowCls = (active: boolean) =>
    cn(
      'w-full text-left flex items-center gap-2.5 h-8 px-2 rounded-md text-sm transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_32px]',
      active ? 'bg-signature-tint text-signature font-semibold' : 'text-sidebar-foreground hover:bg-accent',
    )

  const startRename = (e: React.MouseEvent, agentId: string, current: string) => {
    e.stopPropagation()
    setEditing(agentId)
    setDraft(current)
  }
  const commit = () => {
    if (editing) onRenameAgent(editing, draft.trim())
    setEditing(null)
  }
  const confirm = useConfirm()

  const confirmDelete = async (e: React.MouseEvent, c: ChannelSummary, kind: 'dm' | 'thread' | 'group') => {
    e.stopPropagation()
    const opts = kind === 'dm'
      ? { title: `Delete agent "${c.title}"?`, body: 'This terminates it and erases its messages.', confirmLabel: 'Delete' }
      : kind === 'thread'
        ? { title: `Clear this thread's history?`, body: c.title, confirmLabel: 'Clear' }
        : { title: `Delete group #${c.title}?`, confirmLabel: 'Delete' }
    if (await confirm({ ...opts, tone: 'destructive' })) onDelete(c.id)
  }

  const renderDm = (c: ChannelSummary) => {
    const peerId = dmPeer(c)
    const isEditing = editing === peerId
    const active = selectedChannelId === c.id
    const unread = isUnread(c.id, c.lastMessageAt)
    // A DM is named by its PEER's live identity, not the channel's stored `title`.
    // The runtime stamps an agent-DM channel's title with the agent id (+ it'd go stale on
    // rename anyway), so resolve the alias from the live `agents` roster and only fall back to
    // `c.title` for non-agent peers (human↔human DMs, where title is the operator's displayName).
    const peerName = agents.find((a) => a.id === peerId)?.alias?.trim() || c.title
    return (
      <div
        key={c.id}
        onMouseEnter={() => prefetchChannel(c.id)}
        onFocus={() => prefetchChannel(c.id)}
        // Linear-style active-pill morph: the active row carries a SHARED
        // view-transition-name so the highlight tweens from old-active →
        // new-active across a channel switch. Inactive rows must NOT carry
        // the name (a name must be unique per snapshot — duplicates abort
        // the transition for that pseudo). withViewTransition (audit P0.2)
        // is what gives the API a clean snapshot pair to interpolate.
        style={active ? { viewTransitionName: 'sidebar-active-pill' } : undefined}
        className={cn('group rounded-md flex items-center', active ? 'bg-signature-tint text-signature font-semibold' : 'hover:bg-accent')}
      >
        {isEditing ? (
          <div className="flex items-center gap-1 px-2 py-1 w-full">
            <Input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(null) }}
              className="h-7 text-sm"
              placeholder="name"
            />
            <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Save name" onClick={commit}><Icon icon={Check} size="xs" /></Button>
            <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Cancel rename" onClick={() => setEditing(null)}><Icon icon={X} size="xs" /></Button>
          </div>
        ) : (
          <>
            <div
              role="button"
              tabIndex={0}
              onClick={() => onSelect(c.id)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(c.id) } }}
              className="flex-1 text-left py-[7px] px-[9px] flex items-center gap-2 text-sm min-w-0 cursor-pointer"
            >
              <Avatar id={peerId} label={peerName} status={statusOf(peerId)} size="sm" surface="sidebar" />
              {/* Name is a profile link (Slack-style); the rest of the row opens the DM. */}
              <span
                role="link"
                tabIndex={0}
                onClick={(e) => { e.stopPropagation(); onSelect(`agent.${peerId}`) }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); onSelect(`agent.${peerId}`) } }}
                title={`View ${peerName}'s profile`}
                data-rail-collapse="hide"
                className={cn('truncate capitalize cursor-pointer hover:underline hover:text-sidebar-accent-foreground', unread ? 'font-bold' : 'font-semibold')}
              >
                {clipName(peerName)}
              </span>
              {unread && <Dot size="md" className="ml-auto bg-signature" />}
            </div>
            <button onClick={(e) => startRename(e, peerId, peerName)} className="opacity-0 group-hover:opacity-100 px-1 text-sidebar-muted hover:text-sidebar-foreground" aria-label="Rename agent">
              <Icon icon={Pencil} size="xs" />
            </button>
            {onRecreate && (
              <button onClick={(e) => { e.stopPropagation(); onRecreate(peerId) }} className="opacity-0 group-hover:opacity-100 px-1 text-sidebar-muted hover:text-sidebar-foreground" aria-label="Recreate agent">
                <Icon icon={RotateCcw} size="xs" />
              </button>
            )}
            <button onClick={(e) => confirmDelete(e, c, 'dm')} className="opacity-0 group-hover:opacity-100 pr-2 pl-1 text-sidebar-muted hover:text-destructive" aria-label="Delete agent">
              <Icon icon={Trash2} size="xs" />
            </button>
          </>
        )}
      </div>
    )
  }

  // Human↔human DM row — a teammate, not an agent: avatar + name open the DM. No status dot (humans
  // have no live agent status), no rename/recreate/terminate (those are agent affordances, and you
  // don't "delete" a person).
  const renderPeerDm = (c: ChannelSummary) => {
    const peerId = dmPeer(c)
    const active = selectedChannelId === c.id
    const unread = isUnread(c.id, c.lastMessageAt)
    return (
      <div
        key={c.id}
        onMouseEnter={() => prefetchChannel(c.id)}
        onFocus={() => prefetchChannel(c.id)}
        style={active ? { viewTransitionName: 'sidebar-active-pill' } : undefined}
        className={cn('group rounded-md flex items-center', active ? 'bg-signature-tint text-signature font-semibold' : 'hover:bg-accent')}
      >
        <button onClick={() => onSelect(c.id)} className="flex-1 text-left py-[7px] px-[9px] flex items-center gap-2 text-sm min-w-0">
          <Avatar id={peerId} label={c.title} size="sm" surface="sidebar" />
          <span data-rail-collapse="hide" className={cn('truncate capitalize', unread ? 'font-bold' : 'font-semibold')}>
            {clipName(c.title)}
          </span>
          {unread && <Dot size="md" className="ml-auto bg-signature" />}
        </button>
      </div>
    )
  }

  // Dispatch a DM row by peer kind — agent DMs keep their rename/recreate/terminate affordances.
  const renderDmRow = (c: ChannelSummary) => (peerKind(c) === 'human' ? renderPeerDm(c) : renderDm(c))

  const renderGroup = (c: ChannelSummary) => {
    const unread = isUnread(c.id, c.lastMessageAt)
    const active = selectedChannelId === c.id
    // P5 — a private (#leadership) channel shows a 🔒 instead of the # hash (only members see the row
    // at all). WS5 (D-VOICE-34) — a media room shows its glyph: a phone call gets the phone icon
    // (origin phone_inbound/outbound), a browser room gets video/voice.
    const groupIcon = c.private
      ? Lock
      : !c.media
        ? Hash
        : c.media.origin === 'phone_inbound' || c.media.origin === 'phone_outbound'
          ? Phone
          : c.media.mode === 'video'
            ? Video
            : Volume2
    return (
      <div
        key={c.id}
        onMouseEnter={() => prefetchChannel(c.id)}
        onFocus={() => prefetchChannel(c.id)}
        // See renderDm for the active-pill rationale.
        style={active ? { viewTransitionName: 'sidebar-active-pill' } : undefined}
        className={cn('group rounded-md flex items-center', active ? 'bg-signature-tint text-signature font-semibold' : 'hover:bg-accent')}
      >
        <button onClick={() => onSelect(c.id)} className="flex-1 text-left py-[7px] px-[9px] flex items-center gap-2 text-sm min-w-0">
          <Icon icon={groupIcon} className="shrink-0" />
          <span data-rail-collapse="hide" className={cn('truncate flex-1 capitalize', unread ? 'font-bold' : 'font-semibold')}>{c.title}</span>
          {c.quiet && <span className="text-label-xs text-warning">quiet</span>}
          {countBadge(c)}
        </button>
        <button onClick={(e) => confirmDelete(e, c, 'group')} className="opacity-0 group-hover:opacity-100 pr-2 pl-1 text-sidebar-muted hover:text-destructive" aria-label="Delete group">
          <Icon icon={Trash2} size="xs" />
        </button>
      </div>
    )
  }

  const renderThread = (c: ChannelSummary) => {
    const active = selectedChannelId === c.id
    return (
    <div
      key={c.id}
      onMouseEnter={() => prefetchChannel(c.id)}
      onFocus={() => prefetchChannel(c.id)}
      // See renderDm for the active-pill rationale.
      style={active ? { viewTransitionName: 'sidebar-active-pill' } : undefined}
      className={cn('group rounded-md flex items-center', active ? 'bg-signature-tint text-signature font-semibold' : 'hover:bg-accent')}
    >
      <button onClick={() => onSelect(c.id)} className="flex-1 text-left py-[7px] px-[9px] flex items-center gap-2 text-sm min-w-0">
        <Icon icon={GitBranch} className="shrink-0" />
        <span data-rail-collapse="hide" className="font-mono truncate">{c.title}</span>
      </button>
      <button onClick={(e) => confirmDelete(e, c, 'thread')} className="opacity-0 group-hover:opacity-100 pr-2 pl-1 text-sidebar-muted hover:text-destructive" aria-label="Clear thread history">
        <Icon icon={Trash2} size="xs" />
      </button>
    </div>
    )
  }

  const renderTrace = (a: AgentSummary) => {
    const vid = `agent.${a.id}` // the full Agent Dashboard (Overview · Sessions/Context · Activity)
    return (
      <button key={vid} onClick={() => onSelect(vid)} className={rowCls(selectedChannelId === vid)}>
        <Icon icon={Activity} className="shrink-0" />
        <Dot className={STATUS_DOT[statusOf(a.id)]} pulse={statusOf(a.id) === 'working'} />
        <span data-rail-collapse="hide" className="truncate text-sm font-medium capitalize">{agentLabel(a.id, a.alias)} · profile</span>
      </button>
    )
  }

  const ordered = orderedSections(order, CANONICAL)
  const handleDrop = (target: string) => {
    if (dragKey && dragKey !== target) {
      const next = ordered.filter((k) => k !== dragKey)
      const idx = next.indexOf(target)
      next.splice(idx < 0 ? next.length : idx, 0, dragKey)
      setSectionOrder(next)
    }
    setDragKey(null)
    setOverKey(null)
  }
  const dragProps = (key: string) => ({
    collapsed: !!collapsed[key],
    onToggle: () => toggleSection(key),
    showAll: !!expanded[key],
    onSetShowAll: (value: boolean) => setSectionExpanded(key, value),
    onDragStart: () => setDragKey(key),
    onDragOver: () => setOverKey(key),
    onDrop: () => handleDrop(key),
    onDragEnd: () => { setDragKey(null); setOverKey(null) },
    dragging: dragKey === key,
    dragOver: overKey === key && dragKey !== null && dragKey !== key,
  })

  const eventsRow = (
    <button onClick={() => onSelect('events')} className={rowCls(selectedChannelId === 'events')}>
      <Icon icon={Radio} className="shrink-0" />
      <span className="font-semibold flex-1 capitalize">#events</span>
      <span className="text-label-xs text-sidebar-muted">all</span>
    </button>
  )

  const sections: Record<string, ReactNode> = {
    dms: <SidebarSection key="dms" title="Direct messages" items={dms} cap={8} renderItem={renderDmRow} emptyText="No conversations yet" {...dragProps('dms')} />,
    groups: <SidebarSection key="groups" title="Groups" items={groups} cap={8} renderItem={renderGroup} emptyText="No groups — use +" {...dragProps('groups')} />,
    threads: <SidebarSection key="threads" title="Agent threads" items={threads} cap={8} renderItem={renderThread} emptyText="None yet" {...dragProps('threads')} />,
    traces: <SidebarSection key="traces" title="Traces" items={agents} cap={5} renderItem={renderTrace} pinned={eventsRow} {...dragProps('traces')} />,
  }

  // Outer SidebarChrome (WorkspaceSwitcher + ProfileMenu) is owned by
  // WorkspaceShell now — this component fills the chrome's middle slot only.
  return (
    <>
      <div className="h-10 px-4 flex items-center justify-between shrink-0">
        <span className="text-label-xs uppercase tracking-wider text-muted-foreground">Channels</span>
        <Button variant="ghost" size="icon" className="h-7 w-7 hover:bg-accent" aria-label="New group" onClick={onNewGroup}>
          <Icon icon={Plus} />
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto px-3 pb-3 space-y-1">
        {global && (
          <button onClick={() => onSelect(global.id)} className={rowCls(selectedChannelId === global.id)}>
            <Icon icon={Globe} className="shrink-0" />
            <span data-rail-collapse="hide" className="font-semibold flex-1 truncate capitalize">{global.title}</span>
            {countBadge(global)}
          </button>
        )}
        <button onClick={() => onSelect('threads')} className={rowCls(selectedChannelId === 'threads')}>
          <Icon icon={MessageSquareText} className="shrink-0" />
          <span data-rail-collapse="hide" className="font-semibold flex-1 truncate capitalize">Threads</span>
          {threadsUnread > 0 && (
            <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-label-xs font-semibold text-primary-foreground tabular-nums">
              {threadsUnread}
            </span>
          )}
        </button>
        {ordered.map((k) => sections[k])}
      </div>
    </>
  )
}
