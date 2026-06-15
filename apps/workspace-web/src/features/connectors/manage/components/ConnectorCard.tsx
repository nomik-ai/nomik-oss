// 🟦 PRESENTATION — Per-kind catalog card. The "front door": discover a
// connector and START a connection. It does NOT manage existing connections —
// that lives in the "Connected" control panel above (ConnectionRow). The card
// is deliberately dumb: one "Connect" CTA → the parent opens the method chooser
// (when the provider has >1 way to connect) or runs the single method directly.
// All the per-method knowledge is data (CONNECTOR_META.methods + connectMethodsFor),
// so adding a provider/method needs no card code.

import { Icon, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Badge, Tag } from '@nomik/ui'
import { Info, Check } from 'lucide-react'
import type { CatalogEntry, ConnectorKind } from '../api/connectionsApi'
import { CONNECTOR_META } from '../catalog/meta'
import { ProviderLogo } from './ProviderLogo'

interface ConnectorCardProps {
  entry: CatalogEntry
  hasActiveBinding: boolean
  /** Start a connection. The parent opens the chooser (>1 method) or runs the
   *  single method directly. */
  onConnect: () => void
  /** Disable the CTA — e.g. the connector's only method is OAuth and the server
   *  has no client env configured. Multi-method connectors are never disabled
   *  here (the chooser disables individual unavailable methods). */
  connectDisabled?: boolean
  connectDisabledReason?: string
  /** Dense grid tile: logo + name + a clamped one-line description + a small CTA.
   *  The verbose "manage above" / ToS hints are dropped (they live in the chooser
   *  + the Connected panel). Equal-height across the grid row via h-full + mt-auto. */
  compact?: boolean
  /** Mark a popular/"start here" provider so a first-timer isn't picking blind
   *  from a wall of peer cards. Shown only until the connector is connected. */
  recommended?: boolean
}

// "Why no Pro/Max?" copy — the connector's authModes literally don't include a
// subscription mode (banned per D52); this tooltip just explains the absence.
const NO_SUBSCRIPTION_REASON: Partial<Record<ConnectorKind, string>> = {
  anthropic:
    'Connecting a Claude Pro or Max subscription from third-party tools is forbidden by Anthropic ToS (Feb 2026). Use an API key from console.anthropic.com instead.',
  google:
    'Connecting a Google AI Pro/Ultra subscription from third-party tools was blocked in Feb 2026 (paying accounts were suspended). Use an AI Studio API key instead.',
}

export function ConnectorCard({
  entry,
  hasActiveBinding,
  onConnect,
  connectDisabled,
  connectDisabledReason,
  compact = false,
  recommended = false,
}: ConnectorCardProps) {
  const meta = CONNECTOR_META[entry.kind]
  const tosBlockedSubscription = NO_SUBSCRIPTION_REASON[entry.kind]
  // Marketplace connectors carry no hand-authored CONNECTOR_META description; fall
  // back to the backend category ('E-commerce', 'Accounting') so the tile still
  // says what the connector is at a glance.
  const description = meta?.description ?? entry.category ?? undefined

  // Dense grid tile — logo + name + a clamped one-liner so the catalog is
  // scannable (you can tell what a connector does without opening it), then the
  // CTA pinned to the bottom so every tile in a grid row is the same height.
  if (compact) {
    return (
      <Card className="flex h-full flex-col gap-2 p-3 transition-shadow hover:shadow-md">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex-shrink-0">
            <ProviderLogo kind={entry.kind} size={22} domain={entry.brandDomain} label={entry.displayName} />
          </div>
          <span className="flex-1 truncate text-sm font-medium" title={entry.displayName}>
            {entry.displayName}
          </span>
          {recommended && !hasActiveBinding && (
            <Tag tone="signature" className="flex-shrink-0">Popular</Tag>
          )}
          {hasActiveBinding && (
            <Icon icon={Check} size="sm" className="text-positive flex-shrink-0" aria-label="Connected" />
          )}
        </div>
        {description && (
          <p className="line-clamp-2 text-xs leading-snug text-muted-foreground">{description}</p>
        )}
        <Button
          onClick={onConnect}
          size="sm"
          variant={hasActiveBinding ? 'outline' : 'signature'}
          disabled={connectDisabled}
          title={connectDisabled ? connectDisabledReason : undefined}
          className="mt-auto w-full"
        >
          {hasActiveBinding ? 'Add another' : 'Connect'}
          {/* a11y: title alone isn't announced — append the disabled reason to the
              button's accessible name so AT users hear WHY it can't be clicked. */}
          {connectDisabled && connectDisabledReason && (
            <span className="sr-only"> — {connectDisabledReason}</span>
          )}
        </Button>
      </Card>
    )
  }

  return (
    <Card className="flex flex-col h-full">
      <CardHeader>
        <div className="flex items-start gap-3">
          <div className="flex-shrink-0 mt-0.5">
            <ProviderLogo kind={entry.kind} size={28} domain={entry.brandDomain} label={entry.displayName} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-start justify-between gap-2">
              <div>
                <CardTitle className="text-base">{entry.displayName}</CardTitle>
                <CardDescription className="mt-1">{description ?? entry.displayName}</CardDescription>
              </div>
              {hasActiveBinding && (
                <Badge variant="secondary" aria-label="Already connected">
                  Connected
                </Badge>
              )}
            </div>
          </div>
        </div>
      </CardHeader>

      {/* Body — `flex-1` so the footer CTA stays bottom-aligned across the grid.
          Once connected, point to the control panel; the card never manages. */}
      <CardContent className="flex flex-col gap-2 flex-1">
        {hasActiveBinding && (
          <span className="text-xs text-muted-foreground inline-flex items-center gap-1">
            <Icon icon={Check} size="xs" className="text-positive" />
            Connected — manage it in “Connected” above.
          </span>
        )}
        {tosBlockedSubscription && (
          <span className="text-xs text-muted-foreground inline-flex items-start gap-1 mt-1">
            <Icon icon={Info} size="xs" className="mt-0.5 flex-shrink-0" />
            <span title={tosBlockedSubscription}>Why no Pro/Max subscription option?</span>
          </span>
        )}
      </CardContent>

      <CardFooter className="mt-auto">
        <Button
          onClick={onConnect}
          variant={hasActiveBinding ? 'outline' : 'signature'}
          disabled={connectDisabled}
          title={connectDisabled ? connectDisabledReason : undefined}
          className="w-full"
        >
          {hasActiveBinding ? 'Add another' : 'Connect'}
        </Button>
      </CardFooter>
    </Card>
  )
}
