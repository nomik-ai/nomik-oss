import { type MouseEvent } from 'react'
import { useNavigate } from 'react-router'

// Click handler for native <a> SPA links: in-app navigation with the route-swap
// view transition (so a lazy view never flashes its Suspense fallback mid-fade),
// while modifier / middle clicks fall through to the browser (open-in-new-tab).
// Returns a `go(to)` factory; `onNavigate` (optional) fires after a same-tab nav
// — e.g. to close the mobile drawer.
export function useViewTransitionNav(onNavigate?: () => void) {
  const navigate = useNavigate()
  return (to: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(to, { viewTransition: true })
    onNavigate?.()
  }
}
