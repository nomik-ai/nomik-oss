import { flushSync } from 'react-dom'

type StartViewTransition = (callback: () => void) => unknown

// Wrap a navigation in a View Transition. The DOM mutation (router navigate) is
// flushed SYNCHRONOUSLY inside the transition callback via flushSync: React
// otherwise batches the update for after the callback returns, so the API
// snapshots the OLD DOM as the "new" state — the cross-fade animates old→old and
// the real update (the new view's loading skeleton, then its content) pops in
// afterward with no animation. flushSync forces the post-navigation DOM to exist
// before the API captures the new snapshot, so the skeleton transitions in.
export function withViewTransition(fn: () => void): void {
  if (typeof document === 'undefined') { fn(); return }
  const start = (document as Document & { startViewTransition?: StartViewTransition }).startViewTransition
  if (typeof start !== 'function') { fn(); return }
  start.call(document, () => { flushSync(fn) })
}
