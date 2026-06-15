import { useEffect, useState } from 'react'
import { Button, Icon } from '@nomik/ui'
import { RefreshCw, X } from 'lucide-react'

// Inline banner shown when a new service worker is waiting (per P6:
// inline-over-notifications). Rendered at the top of the app shell;
// dismissible. Click "Refresh" → SW takes control and the page reloads.
//
// virtual:pwa-register is dynamically imported so the SW client code
// only ships in the production bundle that ships a SW; dev (where
// devOptions.enabled is false) skips it entirely.
export function SwUpdateBanner() {
  const [needRefresh, setNeedRefresh] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [updateSW, setUpdateSW] = useState<((reload?: boolean) => Promise<void>) | null>(null)

  useEffect(() => {
    let cancelled = false
    import('virtual:pwa-register')
      .then(({ registerSW }) => {
        if (cancelled) return
        const fn = registerSW({
          onNeedRefresh() { setNeedRefresh(true) },
        })
        setUpdateSW(() => fn)
      })
      .catch(() => { /* virtual module unavailable in dev / non-PWA builds */ })
    return () => { cancelled = true }
  }, [])

  if (!needRefresh || dismissed || !updateSW) return null

  return (
    <div className="fixed top-2 left-1/2 -translate-x-1/2 z-modal flex items-center gap-3 px-3 py-2 rounded-md bg-card border border-border shadow-md">
      <span className="text-sm font-medium">New version available</span>
      <Button size="sm" variant="default" onClick={() => updateSW(true)}>
        <Icon icon={RefreshCw} size="sm" className="mr-1.5" />
        Refresh
      </Button>
      <Button
        size="icon"
        variant="ghost"
        aria-label="Dismiss"
        className="h-7 w-7"
        onClick={() => setDismissed(true)}
      >
        <Icon icon={X} size="sm" />
      </Button>
    </div>
  )
}
