// 🟦 PRESENTATION — connection-method chooser.
//
// The card is the front door ("Connect"); when a provider has more than one way
// to connect (Google Workspace: just-me vs whole-company; an LLM: paste-key vs
// federation; Microsoft 365 later: same shape), this sheet presents the choices
// as tagged option rows so the operator instantly sees which path is theirs.
// Data-driven from CONNECTOR_META.methods (connectMethodsFor) — no per-provider
// code. Picking a row routes to that method's setup flow.

import { Building2, User, ChevronRight } from 'lucide-react'
import { Icon, Button, Badge, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@nomik/ui'
import type { ConnectMethod } from '../catalog/meta'

interface ConnectMethodSheetProps {
  displayName: string
  methods: readonly ConnectMethod[]
  /** OAuth-setup methods need the server's OAuth client env; disable them (with
   *  a hint) when the connector isn't configured. Other methods are unaffected. */
  configured: boolean
  onChoose: (method: ConnectMethod) => void
  onClose: () => void
}

const AUDIENCE = {
  individual: { label: 'For you', icon: User },
  admin: { label: 'For admins / IT', icon: Building2 },
} as const

export function ConnectMethodSheet({ displayName, methods, configured, onChoose, onClose }: ConnectMethodSheetProps) {
  return (
    <Card role="dialog" aria-labelledby="connect-method-title">
      <CardHeader>
        <CardTitle id="connect-method-title">Connect {displayName}</CardTitle>
        <CardDescription>How do you want to connect?</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {methods.map((m) => {
          const aud = AUDIENCE[m.audience]
          const disabled = m.setup === 'oauth' && !configured
          return (
            <Button
              key={m.setup}
              variant="outline"
              onClick={() => onChoose(m)}
              disabled={disabled}
              title={disabled ? `${displayName} OAuth isn’t configured on the server yet.` : undefined}
              className="w-full h-auto items-start justify-start gap-3 whitespace-normal text-left p-3"
            >
              <Icon icon={aud.icon} size="md" className="mt-0.5 text-muted-foreground flex-shrink-0" />
              <span className="flex-1 min-w-0">
                <span className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium">{m.label}</span>
                  <Badge variant="secondary" className="text-label-xs font-normal">{aud.label}</Badge>
                </span>
                <span className="block text-xs text-muted-foreground mt-0.5">{m.blurb}</span>
              </span>
              <Icon icon={ChevronRight} size="sm" className="mt-1 text-muted-foreground flex-shrink-0" />
            </Button>
          )
        })}
      </CardContent>
      <CardFooter className="justify-end">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
      </CardFooter>
    </Card>
  )
}
