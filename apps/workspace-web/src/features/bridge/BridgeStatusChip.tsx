import { Dot } from '@nomik/ui'
import { useBridgeStatus, type BridgeState } from './useBridgeStatus'

// Small, quiet topbar chip: only appears when the Nomik Bridge extension is installed, and shows whether
// it's connected (green), needs approval (amber), or signed out (grey). One glance = "my browser is
// available to agents." (BROWSER-EXTENSION-RELAY §14.)

const DOT: Record<BridgeState, string> = {
  signed_out: 'bg-muted-foreground',
  connecting: 'bg-muted-foreground',
  idle: 'bg-positive',
  pairing: 'bg-brand',
  active: 'bg-positive',
}

const LABEL: Record<BridgeState, string> = {
  signed_out: 'Bridge · signed out',
  connecting: 'Bridge · connecting',
  idle: 'Bridge · connected',
  pairing: 'Bridge · approve the request',
  active: 'Bridge · in use',
}

export function BridgeStatusChip() {
  const { installed, state } = useBridgeStatus()
  if (!installed) return null // nothing to show unless the extension is actually here
  const s = state ?? 'connecting'
  return (
    <span
      className="hidden md:inline-flex items-center gap-1.5 h-7 px-2 rounded-md border border-border text-label-xs text-muted-foreground"
      title={LABEL[s]}
      data-testid="bridge-status"
    >
      <Dot size="sm" className={DOT[s]} />
      Bridge
    </span>
  )
}
