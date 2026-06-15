import { useEffect, useState } from 'react'

// Subscribe to a CSS media query. SSR / old-browser safe (no matchMedia → false). Use this to mount
// EITHER one tree or the other on a breakpoint (e.g. a virtualized DataGrid vs a mobile card-list) — a
// CSS `hidden` toggle would leave the off-screen virtualizer measuring a 0-height box and render nothing
// when revealed.
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const onChange = () => setMatches(mql.matches)
    onChange() // sync in case the query changed between render and effect
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [query])
  return matches
}
