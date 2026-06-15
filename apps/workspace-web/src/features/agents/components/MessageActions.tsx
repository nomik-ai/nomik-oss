import { Link2, MessageSquarePlus, FolderOpen, X, Pencil } from 'lucide-react'
import { Icon, TooltipHint } from '@nomik/ui'

// Hover toolbar (top-right of a message row): reply-in-thread + open-author-workspace + correct +
// copy-link. Reveals on row hover.
//
// Emoji reactions were removed (DEEP-AUDIT-2026-06-15 §2.3): the prior version was localStorage-only,
// so a reaction looked applied but never synced across devices / teammates / agents and the store grew
// unbounded. The affordance is gone until a real backend reactions contract lands (re-add the chips +
// picker here, backed by a synced store, at that point).
//
// Button rounding/dividers use Tailwind first:/last: so the toolbar reads correctly for ANY subset of
// the optional actions (each handler is conditional).
export function MessageActions({
  onReplyInThread, onOpenWorkspace, onCopyLink, onCorrect,
}: { onReplyInThread?: () => void; onOpenWorkspace?: () => void; onCopyLink?: () => void; onCorrect?: () => void }) {
  const btn = 'p-1.5 hover:bg-accent border-l border-border first:border-l-0 first:rounded-l-md last:rounded-r-md'
  return (
    <div className="absolute top-1 right-3 z-sticky hidden group-hover:flex items-center rounded-md border bg-popover shadow-sm">
      {onReplyInThread && (
        <TooltipHint label="Reply in thread">
          <button onClick={onReplyInThread} className={btn} aria-label="Reply in thread">
            <Icon icon={MessageSquarePlus} />
          </button>
        </TooltipHint>
      )}
      {onOpenWorkspace && (
        <TooltipHint label="Open this agent's workspace">
          <button onClick={onOpenWorkspace} className={btn} aria-label="Open this agent's workspace">
            <Icon icon={FolderOpen} />
          </button>
        </TooltipHint>
      )}
      {/* MESSAGE-CORRECTION-SPEC — correct your own message (posts a linked correction, doesn't edit
          in place). Wired only for own, committed messages (MessageRow gates onCorrect). */}
      {onCorrect && (
        <TooltipHint label="Correct this message">
          <button onClick={onCorrect} className={btn} aria-label="Correct this message">
            <Icon icon={Pencil} />
          </button>
        </TooltipHint>
      )}
      {onCopyLink && (
        <TooltipHint label="Copy link to message">
          <button onClick={onCopyLink} className={btn} aria-label="Copy link to message">
            <Icon icon={Link2} />
          </button>
        </TooltipHint>
      )}
    </div>
  )
}

// Hover toolbar for an in-flight agent turn: a single Cancel (interrupt the current turn — NOT a
// container stop). Same shell as MessageActions so the affordance language stays consistent with
// Reply/Copy/Open instead of an inline X in the message body.
export function MessagePendingActions({ onCancel }: { onCancel: () => void }) {
  return (
    <div className="absolute top-1 right-3 z-sticky hidden group-hover:flex items-center rounded-md border bg-popover shadow-sm">
      <TooltipHint label="Cancel this turn (doesn't stop the container)">
        <button onClick={onCancel} className="p-1.5 hover:bg-accent rounded-md text-destructive hover:text-destructive" aria-label="Cancel this turn">
          <Icon icon={X} />
        </button>
      </TooltipHint>
    </div>
  )
}
