// The "N replies" rule between a thread's root and its replies (Slack-style), shown in the thread panel.
export function RepliesDivider({ count }: { count: number }) {
  return (
    <div className="flex items-center gap-2 px-5 my-2">
      <span className="text-xs font-semibold text-muted-foreground whitespace-nowrap">
        {count} {count === 1 ? 'reply' : 'replies'}
      </span>
      <div className="h-px flex-1 bg-border" />
    </div>
  )
}
