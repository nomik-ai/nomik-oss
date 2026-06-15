import { Hash, MessagesSquare } from 'lucide-react'
import { Avatar } from '@/shared/components/ui/avatar'
import { timeAgo } from '@/shared/lib/time'
import { cn, Dot, EmptyState, Icon, LoadingState } from '@nomik/ui'
import { useThreadUnread } from '../hooks/useThreadReads'
import type { ThreadDigest } from '../types'

function ThreadRow({ t, channelLabel, labelOf, onOpen }: { t: ThreadDigest; channelLabel: string; labelOf: (id: string) => string; onOpen: () => void }) {
  const unread = useThreadUnread(t.rootId, t.replyCount)
  const users = t.replyUsers.slice(0, 3)
  return (
    <button onClick={onOpen} className="w-full border-b border-border px-4 py-3 text-left transition-colors hover:bg-accent">
      <div className="mb-1 flex items-center gap-2">
        <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
          <Icon icon={Hash} size="xs" />
          {channelLabel}
        </span>
        <span className="text-code-xs text-muted-foreground">· @{t.rootFromAlias}</span>
        {t.lastReplyAt && <span className="ml-auto text-code-xs text-muted-foreground">{timeAgo(t.lastReplyAt)}</span>}
      </div>
      <div className="mb-1.5 line-clamp-2 text-sm text-foreground/90">{t.rootPreview || '(no preview)'}</div>
      <div className="flex items-center gap-2">
        {users.length > 0 && (
          <span className="flex -space-x-1.5">
            {users.map((id) => (
              <Avatar key={id} id={id} label={labelOf(id)} size="sm" className="ring-2 ring-background" />
            ))}
          </span>
        )}
        {unread > 0 ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
            <Dot className="bg-primary" />
            {unread} new
          </span>
        ) : (
          <span className="text-xs font-semibold text-link">
            {t.replyCount} {t.replyCount === 1 ? 'reply' : 'replies'}
          </span>
        )}
      </div>
    </button>
  )
}

interface ThreadsViewProps {
  threads: ThreadDigest[]
  isLoading: boolean
  labelOf: (id: string) => string
  channelLabelOf: (channelId: string) => string
  onOpenThread: (channelId: string, rootId: string) => void
  className?: string
}

// Slack's global "Threads" inbox: every thread across channels & DMs, newest first; click to open.
export function ThreadsView({ threads, isLoading, labelOf, channelLabelOf, onOpenThread, className }: ThreadsViewProps) {
  return (
    <div className={cn('flex flex-col min-h-0', className)}>
      <div className="h-12 shrink-0 border-b border-border-highlight-soft flex items-center gap-2 px-4 bg-muted/10">
        <Icon icon={MessagesSquare} className="text-primary" />
        <span className="font-semibold">Threads</span>
        <span className="text-code-xs text-muted-foreground">all threads across channels &amp; DMs</span>
      </div>
      {isLoading && threads.length === 0 ? (
        <LoadingState block label="Loading threads…" className="flex-1 justify-center" />
      ) : threads.length === 0 ? (
        <EmptyState icon={MessagesSquare} title="No threads yet" description="Hover a message and pick “Reply in thread” to start one." className="flex-1 justify-center" />
      ) : (
        <div className="flex-1 overflow-y-auto">
          {threads.map((t) => (
            <ThreadRow
              key={`${t.channelId}:${t.rootId}`}
              t={t}
              channelLabel={channelLabelOf(t.channelId)}
              labelOf={labelOf}
              onOpen={() => onOpenThread(t.channelId, t.rootId)}
            />
          ))}
        </div>
      )}
    </div>
  )
}
