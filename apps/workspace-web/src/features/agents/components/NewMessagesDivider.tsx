// Slack-style "New" boundary: a faint accent line marking where messages the viewer hasn't seen since
// their last visit begin. Derived from the per-channel read marker (useUnreadMarker) and rendered
// immediately before the first unread message — it stays put while the unread run grows below it.
// Status by colour, not motion (T5 doctrine); a compact "New" tag at the end (operator preference —
// lighter than a centered banner), no avatar.
export function NewMessagesDivider() {
  return (
    <div role="separator" aria-label="New messages" className="flex items-center gap-2 px-4 my-1.5">
      <div className="h-px flex-1 bg-primary/45" />
      <span className="text-code-xs font-semibold text-primary whitespace-nowrap">New</span>
    </div>
  )
}
