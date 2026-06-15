import { ChevronRight } from 'lucide-react'
import { Avatar } from '@/shared/components/ui/avatar'
import { Avatar as BrandAvatar } from '@nomik/ui/patterns'
import { isOracle } from '@/shared/lib/identity'
import { timeAgo } from '@/shared/lib/time'
import { cn, Dot, Icon } from '@nomik/ui'
import { useThreadUnread } from '../hooks/useThreadReads'
import type { ThreadSummary } from '../types'

interface ThreadFooterProps {
  summary: ThreadSummary
  labelOf: (id: string) => string
  active?: boolean
  onOpen: () => void
}

// The clickable thread-link under a root message (Slack-style): a small avatar stack of repliers, a
// brand-tinted "N replies" link, and the last-reply time — the whole row opens the thread. Shows
// "N new replies" (brand + a dot) when the operator follows the thread and replies arrived since they read.
//
// Rendered INSIDE MessageRow's content column (not as a sibling row), so it shares the parent's
// hover/active/scroll/measurement unit. No left padding is needed — the content column already sits
// past the avatar gutter. Direct hover-bg on the button is dropped because the parent row's hover
// already covers it; only the subtle border-border hover stays as a chip-specific interaction signal.
export function ThreadFooter({ summary, labelOf, active, onOpen }: ThreadFooterProps) {
  const users = summary.replyUsers.slice(0, 3)
  const extra = summary.replyUsers.length - users.length
  const unread = useThreadUnread(summary.rootId, summary.replyCount)
  return (
    <div className="mt-1.5 -ml-[13px]">
      <button
        type="button"
        onClick={onOpen}
        aria-label={unread > 0 ? `View thread, ${unread} new replies` : `View thread, ${summary.replyCount} replies`}
        className={cn(
          // -ml-3 on the outer offsets the px-3 below, so the chip's CONTENT
          // (avatars + "N replies") aligns with the message text's left edge
          // while the chip's hover-bg still has 12px of internal horizontal
          // breath. Slack/Discord "outdented chip" pattern.
          'group/thread inline-flex items-center gap-3 rounded-md border border-transparent px-3 py-[5px] text-left transition-colors',
          active
            ? 'bg-signature-tint text-signature font-bold border-signature/30'
            : 'hover:border-border'
        )}
      >
        {users.length > 0 && (
          <span className="flex -space-x-1.5">
            {users.map((id) => {
              const label = labelOf(id)
              // Nomik gets the brand-tinted NomikMark recipe (matching chat
              // MessageAvatar), so an agent-in-thread reads as the brand
              // speaking — not generic initials. Other agents/humans keep
              // the persona-coloured monogram via the workspace Avatar wrapper.
              if (isOracle(label)) {
                return <BrandAvatar key={id} name={label} size="sm" tone="oracle" className="ring-2 ring-background" />
              }
              return <Avatar key={id} id={id} label={label} size="sm" className="ring-2 ring-background" />
            })}
            {extra > 0 && (
              <span className="h-6 w-6 rounded-md bg-muted text-label-xs font-medium text-muted-foreground flex items-center justify-center ring-2 ring-background">
                +{extra}
              </span>
            )}
          </span>
        )}

        {unread > 0 ? (
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary">
            <Dot className="bg-primary" />
            {unread} new {unread === 1 ? 'reply' : 'replies'}
          </span>
        ) : (
          <span className="text-sm font-medium text-link">
            {summary.replyCount} {summary.replyCount === 1 ? 'reply' : 'replies'}
          </span>
        )}

        {summary.lastReplyAt && (
          <span className="text-xs text-muted-foreground">Last reply {timeAgo(summary.lastReplyAt)}</span>
        )}

        <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground opacity-0 transition-opacity group-hover/thread:opacity-100">
          View thread <Icon icon={ChevronRight} size="sm" />
        </span>
      </button>
    </div>
  )
}
