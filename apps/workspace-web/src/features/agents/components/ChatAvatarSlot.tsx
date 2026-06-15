import type { ReactNode } from 'react'

// Shared avatar gutter for every chat row — MessageRow (incl. its in-flight
// pending placeholder) + BudgetPausedRow. Centralizing the wrapper guarantees
// the avatar sits at the exact same x and y across row types; otherwise a row
// type drifting (e.g. px-4 vs px-5, no pt) makes the avatar column zig-zag.
//
// T5 SPACING_AND_LAYOUT_SPEC.md §5: slot width = avatar width (32px), no extra
// breathing room. The row's outer gap-[11px] (spec) lands body text at body
// edge = feed-pad(17) + avatar(32) + gap(11) = 60px from panel left. A wider
// gutter would push that off by 8px and break the "header title left ==
// first avatar left" alignment law (§10 law 2).
//
// `items-start` is load-bearing: without it the flex's default cross-axis
// alignment drifts the avatar to the vertical center of a multi-line message,
// instead of pinning it to the first text line.
export function ChatAvatarSlot({ children }: { children: ReactNode }) {
  return <div className="w-8 shrink-0 flex items-start justify-center">{children}</div>
}
