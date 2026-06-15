import { SkeletonRow } from '@nomik/ui'

interface MessageListSkeletonProps {
  count?: number
  className?: string
}

export function MessageListSkeleton({ count = 10, className }: MessageListSkeletonProps) {
  return (
    // flex-1 + min-h-0 fills the whole feed area; overflow-hidden clips the
    // surplus rows on short screens so the placeholder covers the page without
    // ever scrolling. Enough rows to fill a tall viewport so the channel
    // transition cross-fades full→full instead of into a sparse, top-clustered stub.
    <div className={className ?? 'flex-1 min-h-0 overflow-hidden p-4 space-y-4'}>
      {Array.from({ length: count }).map((_, i) => (
        // Alternate 1-line and 2-line bodies so the placeholder doesn't read
        // as a suspiciously regular pattern — mirrors how a real feed mixes
        // short acks with multi-sentence replies.
        <SkeletonRow key={i} lines={i % 3 === 0 ? 1 : 2} />
      ))}
    </div>
  )
}
