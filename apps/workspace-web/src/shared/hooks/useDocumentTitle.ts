import { useEffect } from 'react'

// Set document.title so an unread / pending-approval count is visible from the
// tab strip — the classic Slack/Discord native-app cue. Restores the previous
// title on unmount so re-mounting components don't leave a stale badge.
export function useDocumentTitle(...parts: Array<string | number | false | null | undefined>): void {
  const next = parts
    .filter((p): p is string | number => typeof p === 'string' || typeof p === 'number')
    .map((p) => String(p))
    .filter((p) => p.length > 0)
    .join(' · ')
  useEffect(() => {
    if (typeof document === 'undefined' || !next) return
    const prev = document.title
    document.title = next
    return () => { document.title = prev }
  }, [next])
}
