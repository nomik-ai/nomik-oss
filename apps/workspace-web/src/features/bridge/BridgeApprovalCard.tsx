import { Button, Dot } from '@nomik/ui'
import { useBridgeStatus } from './useBridgeStatus'

// In-app pairing consent (BROWSER-EXTENSION-RELAY §14). When a Nomik agent asks to drive the user's
// own browser, the request now surfaces RIGHT HERE — in the app where the work is happening — instead
// of forcing the user to hunt for the extension's toolbar popup. Approve/decline relays to the
// extension's background worker through the bridge content script (same path the popup uses).
//
// Fixed, bottom-right, above content. Only mounts when the extension is installed AND a request is
// pending — otherwise renders nothing.
export function BridgeApprovalCard() {
  const { installed, pending, accept, reject } = useBridgeStatus()
  if (!installed || !pending) return null

  return (
    <div
      className="fixed bottom-4 right-4 z-modal w-[360px] max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-surface-1 p-4 shadow-lg"
      role="alertdialog"
      aria-label="Browser pairing request"
      data-testid="bridge-approval-card"
    >
      <div className="flex items-center gap-2">
        <Dot size="md" className="bg-brand" />
        <span className="text-label-sm font-medium text-foreground">Browser request</span>
      </div>
      <p className="mt-2 text-body-sm text-muted-foreground">
        <span className="font-medium text-foreground">{pending.agent.name}</span> wants to use your
        browser on:
      </p>
      <ul className="mt-1.5 space-y-0.5">
        {pending.allowlist.map((origin) => (
          <li key={origin} className="truncate text-label-xs text-muted-foreground">
            {origin}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-label-xs text-muted-foreground">
        Chrome will show a “Nomik Bridge is debugging this browser” bar while it’s active. Close that
        bar or Stop in the extension to end it instantly.
      </p>
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => reject(pending.pairingCode)}>
          Deny
        </Button>
        <Button variant="default" size="sm" onClick={() => accept(pending.pairingCode)}>
          Allow
        </Button>
      </div>
    </div>
  )
}
