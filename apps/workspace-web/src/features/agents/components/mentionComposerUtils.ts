// Companion utilities for `MentionComposer` — kept in a separate file so the
// component file can be a pure-component module (Fast Refresh only re-renders
// components, not arbitrary exports; splitting the focus-click predicate out
// lets the composer hot-reload cleanly).

import type { MouseEvent } from 'react'

// Whether a click in the message transcript should redirect focus into the
// composer (Slack/Discord behaviour). Only a primary-button click on
// non-interactive content with no active text selection — so it never steals
// a right-click context menu, a link/button, or an in-progress selection.
export function shouldFocusComposer(e: MouseEvent<HTMLElement>): boolean {
  if (e.button !== 0) return false
  if (window.getSelection()?.toString()) return false
  const el = e.target as HTMLElement | null
  return !el?.closest('button,a,input,textarea,select,label,[role="button"],[contenteditable="true"]')
}
