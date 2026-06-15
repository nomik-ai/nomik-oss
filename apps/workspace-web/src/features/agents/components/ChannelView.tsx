import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MessageSquare } from 'lucide-react'
import { Icon } from '@nomik/ui'
import { MessageListSkeleton } from '@/shared/components/skeletons/MessageListSkeleton'
import { MentionComposer, type MentionCandidate, type MentionComposerHandle } from './MentionComposer'
import { shouldFocusComposer } from './mentionComposerUtils'
import { ChannelHeader } from './ChannelHeader'
import { MessageList } from './MessageList'
import { ApprovalDock } from './ApprovalDock'
import type { ControlFn } from './BudgetPausedRow'
import type { AgentLimit, Turn } from '../hooks/useChannelTimeline'
import { isChatMessage, type AgentLiveStatus, type AgentSummary, type ChannelMessage, type ChannelSummary, type MessageAudience } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { workspaceScopedKey } from '@/features/auth/activeWorkspace'
import { useWorkspaceMembers } from '../hooks/useWorkspaceMembers'
import type { ScopeTarget } from '../lib/messageAudience'

export interface ChannelViewProps {
  channel: ChannelSummary | undefined
  messages: ChannelMessage[]
  isLoading: boolean
  // True while react-query is serving the PREVIOUS channel's messages as a keepPreviousData
  // placeholder (cold switch — the target channel has no cached page yet). During this window
  // `messages` belong to the channel you just left, so rendering them under the new header shows the
  // wrong transcript AND, because that prior channel is usually taller (you switch into a short DM from
  // #global/a group), its scrollbar then collapses to the DM's height → the "scrollbar glitch on DM
  // switch". We render the (non-scrolling) skeleton instead until the real page settles. Warm /
  // hover-prefetched switches are NOT placeholders, so they still render instantly with no skeleton.
  isStalePlaceholder?: boolean
  // True once this channel's own fresh page is in (not a keepPreviousData/stale placeholder) — gates
  // the unread divider's landing + mark-read.
  messagesSettled?: boolean
  connected: boolean
  mentionCandidates: MentionCandidate[]
  sending: boolean
  live: Map<string, Turn>
  bound: Map<string, Turn>
  pending: Map<string, Turn[]>
  limits: Map<string, AgentLimit>
  liveTick?: number // bumps on EVERY activity event (incl. assistant_delta) — used by liveSig + per-row streamingTick
  structVersion?: number // bumps only on STRUCTURAL events — used by MessageList.items memo (R8)
  focusMessageId?: string
  labelOf: (id: string) => string
  statusOf: (id: string) => AgentLiveStatus
  resolveMention: (token: string) => string | null
  resolveChannel: (token: string) => string | null
  onNavigateAgent: (id: string) => void
  onChannelClick: (id: string) => void
  onOpenAgentTrace?: (id: string) => void
  onOpenMessage?: (id: string) => void
  onOpenMessageAt?: (channelId: string, messageId: string) => void
  // MESSAGE-CORRECTION-SPEC — `opts.correctsId` set when the send is a correction (composer in
  // correction mode). Optional so non-correcting sends and other callers are unchanged.
  // next-UX P1 (scoped messages) — `opts.audience` carries the composer scope-picker's request.
  onSend: (content: string, opts?: { correctsId?: string; audience?: MessageAudience }) => void
  onToggleQuiet: () => void
  // Add agents from the workspace fleet into this channel. The channel header's
  // members dropdown surfaces an "Add member" panel that lists `allAgents` minus
  // current members, with search + multi-select checkboxes.
  onAddMembers?: (memberIds: string[]) => void
  allAgents?: AgentSummary[]
  onDelete: () => void
  onCancelAgent: (id: string) => void
  onControl?: ControlFn
  onRecreate?: (id: string) => void
  onReachStart?: () => void
  loadingOlder?: boolean
  onOpenThread?: (rootId: string) => void
  onReplyInThread?: (id: string) => void
  onOpenWidget?: (messageId: string) => void
  activeThreadRootId?: string
  onOpenProfile?: (id: string) => void
  headerActions?: ReactNode
}

export function ChannelView(props: ChannelViewProps) {
  const { channel } = props
  const composerRef = useRef<MentionComposerHandle>(null)
  // The composer floats OVER the transcript so messages slide UNDER the dock (operator-preferred
  // UX — a deliberate divergence from LAYOUT_AND_UX §7's "no overlay"). Measure the floating
  // bottom group (dock + composer) and reserve that height PLUS a 16px UI margin at the foot of
  // the scroller, so at the bottom the latest message rests clearly ABOVE the composer line with
  // a gap (never touching it or hidden behind it).
  const COMPOSER_GAP = 32
  const overlayRef = useRef<HTMLDivElement>(null)
  const [bottomInset, setBottomInset] = useState(0)
  useEffect(() => {
    const el = overlayRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const measure = () => setBottomInset(el.getBoundingClientRect().height + COMPOSER_GAP)
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    measure()
    return () => ro.disconnect()
  }, [channel?.id])

  // MESSAGE-CORRECTION-SPEC — pure render-time derivation: the operator's most recent own,
  // non-pending message → the ↑ correction target. (The "corrected" markers are derived inside
  // MessageList, which owns the rendered rows.) Recomputes only when the message array changes.
  const lastOwnMessage = useMemo(() => {
    const me = getOperatorId()
    for (let i = props.messages.length - 1; i >= 0; i--) {
      const m = props.messages[i]
      if (isChatMessage(m) && m.from === me && !m.pending) return { id: m.id, content: m.content }
    }
    return undefined
  }, [props.messages])
  // The per-message hover "Correct" action drives the composer into correction mode. useCallback so
  // the prop stays stable (MessageRow is memo'd — a fresh fn each render would defeat it).
  const handleCorrect = useCallback((id: string, content: string) => {
    composerRef.current?.startCorrection({ id, content })
  }, [])

  // next-UX P1 (frame 08) — the scope-picker's selectable parties: the channel's members minus
  // the operator (the author is always implicitly in the audience), labelled like everywhere else.
  // DMs skip — a 2-party transcript IS its audience (gaps/03 surface 5).
  //
  // ID-SPACE TRANSLATION (the trap this closes): channel member records carry identity PRINCIPAL
  // ids (WorkspaceGeneralChannel seeds ownerPrincipalId), but chat `from`/viewer checks run in
  // USER-id space (runtime-api recordHuman keys humans by JWT userId — `msg.from === getOperatorId()`
  // everywhere in this feature). A human target must therefore be offered by their USER id, or
  // canViewMessage would never match and the message would silently exclude the very person it was
  // scoped TO (fail-closed, but wrong). Humans resolve through the workspace roster (principal →
  // userId); unresolvable humans are DROPPED, never offered broken. Agent ids are one space.
  const { labelOf } = props
  const { data: roster } = useWorkspaceMembers()
  const scopeTargets = useMemo<ScopeTarget[] | undefined>(() => {
    if (!channel || channel.kind === 'dm') return undefined
    const me = getOperatorId()
    // Classify by the ROSTER, not the channel record's `kind` — the legacy member-replace
    // path (PATCH /channels/:id) stamps every id 'agent', so humans masquerade as agents in
    // live channel data. A member id that resolves to a human principal translates to its
    // userId; anything else (runtime agent ids never appear in the roster) is an agent.
    const byPrincipal = new Map((roster ?? []).filter((r) => r.type === 'human').map((r) => [r.principalId, r]))
    const out: ScopeTarget[] = []
    const seen = new Set<string>()
    for (const m of channel.members) {
      const row = byPrincipal.get(m.id)
      const target: ScopeTarget | null = row
        ? row.userId && row.userId !== me
          ? { id: row.userId, label: row.displayName?.trim() || labelOf(row.userId), kind: 'human' }
          : null // the operator themself (implicit) or an unresolvable human — never offer
        : m.id !== me
          ? { id: m.id, label: labelOf(m.id), kind: 'agent' }
          : null
      if (target && !seen.has(target.id)) {
        seen.add(target.id)
        out.push(target)
      }
    }
    return out
  }, [channel, labelOf, roster])

  if (!channel) {
    return (
      <div className="flex-1 flex items-center justify-center text-muted-foreground">
        <Icon icon={MessageSquare} size="2xl" className="opacity-30" />
      </div>
    )
  }

  const isDm = channel.kind === 'dm'
  const readOnly = isDm && !channel.members.some((m) => m.id === getOperatorId())
  const empty = !props.isLoading && props.messages.length === 0 && props.live.size === 0

  return (
    <div
      className="flex-1 flex flex-col min-h-0"
      onMouseUp={(e) => { if (shouldFocusComposer(e)) composerRef.current?.focus() }}
    >
      <ChannelHeader
        channel={channel}
        connected={props.connected}
        labelOf={props.labelOf}
        statusOf={props.statusOf}
        onToggleQuiet={props.onToggleQuiet}
        onAddMembers={props.onAddMembers}
        allAgents={props.allAgents}
        onDelete={props.onDelete}
        onRecreate={props.onRecreate}
        onOpenProfile={props.onOpenProfile}
        headerActions={props.headerActions}
      />

      <div className="relative flex-1 min-h-0 flex flex-col">
        {(props.isLoading && props.messages.length === 0) || props.isStalePlaceholder ? (
          <MessageListSkeleton />
        ) : empty ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center text-muted-foreground">
            <Icon icon={MessageSquare} size="2xl" className="mb-3 opacity-40" />
            <p className="text-sm">No messages yet in #{channel.title}.</p>
            <p className="text-xs mt-1">
              {channel.policy.trigger === 'all'
                ? 'Just type — every online agent in this channel answers.'
                : 'Use @ to address an agent — only mentioned agents are pinged.'}
            </p>
          </div>
        ) : (
          <MessageList
            // No `key={channel.id}` — that would force a full remount of the
            // virtualizer + every <ChatMarkdown> AST on every switch. Item keys
            // are stable per message id; StickyList's `resetKey` (passed down
            // by MessageList) clears scroll bookkeeping when the channel
            // changes, so the cheap caches survive without bleeding the prior
            // channel's scroll/stick state.
            // Workspace-scope the scroll-position key: channel ids aren't unique
            // across workspaces (every workspace's default channel is the literal
            // 'global'), so a bare `channel:global` restored workspace A's scroll
            // offset after switching to workspace B. Mirrors the draft/unread maps.
            storageKey={workspaceScopedKey(`channel:${channel.id}`)}
            channelId={channel.id}
            isPrivateChannel={!!channel.private}
            messages={props.messages}
            messagesSettled={props.messagesSettled}
            bound={props.bound}
            pending={props.pending}
            live={props.live}
            limits={props.limits}
            liveTick={props.liveTick}
            structVersion={props.structVersion}
            focusMessageId={props.focusMessageId}
            labelOf={props.labelOf}
            resolveMention={props.resolveMention}
            resolveChannel={props.resolveChannel}
            onNavigateAgent={props.onNavigateAgent}
            onChannelClick={props.onChannelClick}
            onOpenAgentTrace={props.onOpenAgentTrace}
            onOpenMessage={props.onOpenMessage}
            onCancelAgent={props.onCancelAgent}
            onControl={props.onControl}
            onReachStart={props.onReachStart}
            loadingOlder={props.loadingOlder}
            onOpenThread={props.onOpenThread}
            onReplyInThread={props.onReplyInThread}
            onOpenWidget={props.onOpenWidget}
            activeThreadRootId={props.activeThreadRootId}
            onOpenProfile={props.onOpenProfile}
            bottomInset={bottomInset}
            onCorrect={handleCorrect}
          />
        )}

        {/* Bottom group floats OVER the transcript (transparent frame) so messages stay
          * visible sliding UNDER the composer dock — operator-preferred UX (a deliberate
          * divergence from §7's "no overlay"). The feed reserves the measured height of this
          * group (bottomInset) so the latest message never hides behind it; the composer
          * (self-center · max-w-3xl) centers in this flex column. D-APPROVAL-INLINE — the
          * dock holds the channel's approvals via the composer topSlot below. */}
        <div ref={overlayRef} className="absolute inset-x-0 bottom-0 flex flex-col">
          {readOnly ? (
            <div className="border-t p-3 text-xs text-muted-foreground text-center bg-background">Read-only: conversation between two agents.</div>
          ) : (
            <MentionComposer
              candidates={props.mentionCandidates}
              onSend={props.onSend}
              sending={props.sending}
              scopeKey={channel.id}
              focusKey={channel.id}
              ref={composerRef}
              scopeTargets={scopeTargets}
              lastOwnMessage={lastOwnMessage}
              placeholder={channel.policy.trigger === 'all' ? `Message #${channel.title} — everyone answers` : `Message #${channel.title} — use @ to address an agent`}
              topSlot={
                <ApprovalDock
                  labelOf={props.labelOf}
                  onOpenContext={(cid, mid) => (mid && props.onOpenMessageAt ? props.onOpenMessageAt(cid, mid) : props.onChannelClick(cid))}
                  variant="embedded"
                />
              }
            />
          )}
        </div>
      </div>
    </div>
  )
}
