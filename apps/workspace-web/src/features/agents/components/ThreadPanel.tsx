import { useEffect, useMemo, useRef, useState } from 'react'
import { X, MessagesSquare } from 'lucide-react'
import { Button, Checkbox, Icon } from '@nomik/ui'
import { Skeleton } from '@nomik/ui'
import { useThread } from '../hooks/useThread'
import { usePostThreadReply } from '../hooks/usePostThreadReply'
import { useChannelTimeline } from '../hooks/useChannelTimeline'
import { markThreadRead } from '../hooks/useThreadReads'
import { restoreDraft } from '../hooks/useDraft'
import { workspaceScopedKey } from '@/features/auth/activeWorkspace'
import { MentionComposer, type MentionCandidate, type MentionComposerHandle } from './MentionComposer'
import { shouldFocusComposer } from './mentionComposerUtils'
import { ThreadView } from './ThreadView'
import type { ControlFn } from './BudgetPausedRow'
import { type AgentLiveStatus } from '../types'
import { getOperatorId } from '@/features/auth/operator'

export interface ThreadPanelProps {
  channelId: string
  rootId: string
  channelTitle: string
  labelOf: (id: string) => string
  statusOf: (id: string) => AgentLiveStatus
  resolveMention: (token: string) => string | null
  resolveChannel: (token: string) => string | null
  mentionCandidates: MentionCandidate[]
  onClose: () => void
  onNavigateAgent: (id: string) => void
  onChannelClick: (id: string) => void
  onOpenAgentTrace?: (id: string) => void
  onCancelAgent?: (id: string) => void
  onControl?: ControlFn
}

// Slack-style thread side panel: root → "N replies" → live replies → composer (with "Also send to
// #channel"). Lives beside the channel on md+ (split pane) and as a full-screen sheet below md
// (the layout wraps it). Reuses the same data/timeline/list primitives as the channel.
export function ThreadPanel(props: ThreadPanelProps) {
  const { channelId, rootId } = props
  const composerRef = useRef<MentionComposerHandle>(null)
  const scopeKey = `${channelId}:t:${rootId}` // draft + timeline key for this thread
  const { root, replies, isLoading, settled: repliesSettled, loadOlder, loadingOlder, hasMore } = useThread(channelId, rootId)
  const reply = usePostThreadReply(channelId, rootId)
  const [broadcast, setBroadcast] = useState(false)

  // Viewing a thread follows it and marks it read; new replies arriving while it's open stay read
  // (so the channel footer never shows "N new" for the thread you're looking at).
  useEffect(() => {
    markThreadRead(rootId, replies.length)
  }, [rootId, replies.length])

  // Agents active in this thread (root author + repliers, online) — for the live "thinking" trace.
  // Destructure `statusOf` outside the memo so it lands in deps cleanly (ESLint
  // discourages `props.X` deps; the preferred shape is a local variable).
  const { statusOf } = props
  const threadAgentIds = useMemo(() => {
    const ids = new Set<string>()
    if (root && root.from !== getOperatorId()) ids.add(root.from)
    for (const r of replies) if (r.from !== getOperatorId()) ids.add(r.from)
    return [...ids].filter((id) => statusOf(id) !== 'offline').slice(0, 12)
  }, [root, replies, statusOf])

  const { live, bound, pending, limits, tick: liveTick, structVersion } = useChannelTimeline(scopeKey, threadAgentIds, replies)

  const handleSend = (content: string) => {
    reply.mutate(
      { content, clientId: crypto.randomUUID(), broadcast },
      { onError: () => restoreDraft(workspaceScopedKey(scopeKey), content) } // composer cleared on submit — give it back
    )
  }

  return (
    <aside
      className="flex flex-col min-h-0 h-full w-full border-l border-border-highlight-soft bg-background"
      onMouseUp={(e) => { if (shouldFocusComposer(e)) composerRef.current?.focus() }}
    >
      <header className="h-12 shrink-0 border-b border-border-highlight-soft flex items-center gap-2 px-3 bg-channel-header">
        <Icon icon={MessagesSquare} className="text-primary" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold leading-tight">Thread</div>
          <div className="text-code-xs text-muted-foreground truncate">#{props.channelTitle}</div>
        </div>
        <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Close thread" onClick={props.onClose}>
          <Icon icon={X} size="sm" />
        </Button>
      </header>

      {/* Breath between the thread top-bar and the first message — without this,
          the root message's groupHead py-[7px] sits ~7px below the header border,
          which reads as cramped in the narrower thread column. */}
      <div className="h-2 shrink-0" aria-hidden="true" />

      {isLoading && !root ? (
        <div className="flex-1 p-4 space-y-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex gap-3">
              <Skeleton className="h-9 w-9" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-3 w-32" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <ThreadView
          channelId={channelId}
          scopeKey={scopeKey}
          messagesSettled={repliesSettled}
          root={root}
          replies={replies}
          bound={bound}
          pending={pending}
          live={live}
          limits={limits}
          liveTick={liveTick}
          structVersion={structVersion}
          labelOf={props.labelOf}
          resolveMention={props.resolveMention}
          resolveChannel={props.resolveChannel}
          onNavigateAgent={props.onNavigateAgent}
          onChannelClick={props.onChannelClick}
          onOpenAgentTrace={props.onOpenAgentTrace}
          onCancelAgent={props.onCancelAgent}
          onControl={props.onControl}
          onReachStart={hasMore ? loadOlder : undefined}
          loadingOlder={loadingOlder}
        />
      )}

      <MentionComposer
        candidates={props.mentionCandidates}
        onSend={handleSend}
        sending={reply.isPending}
        scopeKey={scopeKey}
        focusKey={rootId}
        ref={composerRef}
        placeholder="Reply…"
        transitionName="thread-composer"
        inset="compact"
        trailing={
          <label className="flex items-center gap-1.5 text-code-xs text-muted-foreground cursor-pointer select-none mr-1">
            <Checkbox
              checked={broadcast}
              onCheckedChange={(c) => setBroadcast(c === true)}
              className="h-3.5 w-3.5"
              aria-label={`Also send to #${props.channelTitle}`}
            />
            Also send to #{props.channelTitle}
          </label>
        }
      />
    </aside>
  )
}
