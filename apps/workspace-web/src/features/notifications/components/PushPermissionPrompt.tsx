import { useState } from 'react'
import { Button, Card, Icon } from '@nomik/ui'
import { Bell, X } from 'lucide-react'
import { toast } from 'sonner'
import { usePushNotifications } from '../hooks/usePushNotifications'

// Contextual soft-prompt to enable Web Push (NOTIFICATION-ENGINE §3). Appears ONLY
// when the app can genuinely prompt — supported + VAPID configured + permission still
// 'default' + not yet subscribed (the hook's `prompt` state) — and the user hasn't
// dismissed it. Clicking Enable fires the NATIVE permission request from inside a user
// gesture, which is the SOTA pattern: browsers penalize (quieter UI / auto-block) any
// site that calls requestPermission() on page load. Dismissal is remembered so we
// never nag. Self-hides in dev (SW disabled → state 'unsupported') and before sign-in
// (push-config 401 → 'unconfigured').

const DISMISS_KEY = 'nomik.push.prompt.dismissed'

export function PushPermissionPrompt() {
  const { state, subscribe } = usePushNotifications()
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(DISMISS_KEY) === '1' } catch { return false }
  })

  if (dismissed || state !== 'prompt') return null

  const enable = () => {
    void subscribe().catch((e) =>
      toast.error('Could not enable notifications', { description: (e as Error).message }),
    )
  }
  const notNow = () => {
    try { localStorage.setItem(DISMISS_KEY, '1') } catch { /* private mode — just hide for the session */ }
    setDismissed(true)
  }

  return (
    <Card padding="none" className="fixed bottom-4 left-1/2 z-modal flex max-w-md -translate-x-1/2 items-center gap-3 rounded-md border-border px-4 py-3 shadow-md">
      <Icon icon={Bell} size="sm" className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 text-sm">
        <span className="block font-medium">Turn on notifications</span>
        <span className="block text-code-xs text-muted-foreground">Get approvals + mentions even when Nomik is closed.</span>
      </span>
      <Button size="sm" variant="default" onClick={enable}>Enable</Button>
      <Button size="icon" variant="ghost" aria-label="Not now" className="h-7 w-7" onClick={notNow}>
        <Icon icon={X} size="sm" />
      </Button>
    </Card>
  )
}
