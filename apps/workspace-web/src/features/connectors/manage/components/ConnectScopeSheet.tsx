// 🟦 PRESENTATION — CONNECTOR-PRINCIPAL-BINDING §11.2 — install-time scope picker.
//
// For `either` kinds whose scope isn't already expressed by a method row (github, slack — Google
// Workspace uses its just-me/whole-company methods instead), this sheet asks the one question that
// decides whose data an agent can reach: connect this for JUST ME (personal — only agents I wake use
// it; no other member can) or for the WHOLE WORKSPACE (shared). Picking Personal also renders the
// honest reassurances the architecture literally keeps (§11.2.1). Choosing Workspace for a connector
// that uses YOUR account token is a loud, acknowledged act (the warning is the consent the backend's
// 412 demands). Card-based to match ConnectMethodSheet; rendered inside the same ModalShell.

import { Building2, User, ChevronRight, Lock, ShieldOff, Undo2 } from 'lucide-react'
import { Icon, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@nomik/ui'
import type { BindingScope } from '../api/connectionsApi'

interface ConnectScopeSheetProps {
  displayName: string
  /** scope = which binding to create; acknowledgedShare = true when the user knowingly chose the
   *  workspace scope (pre-satisfies the backend's loud-consent 412 — this sheet only shows for
   *  github/slack, which always connect with the installer's own account token). */
  onChoose: (scope: BindingScope, acknowledgedShare: boolean) => void
  onClose: () => void
}

export function ConnectScopeSheet({ displayName, onChoose, onClose }: ConnectScopeSheetProps) {
  const ws = 'this workspace'
  return (
    <Card role="dialog" aria-labelledby="connect-scope-title">
      <CardHeader>
        <CardTitle id="connect-scope-title">Connect {displayName}</CardTitle>
        <CardDescription>How should this connection be scoped?</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {/* Personal */}
        <Button
          variant="outline"
          onClick={() => onChoose('principal', false)}
          className="w-full h-auto items-start justify-start gap-3 whitespace-normal text-left p-3"
        >
          <Icon icon={User} size="md" className="mt-0.5 text-muted-foreground flex-shrink-0" />
          <span className="flex-1 min-w-0">
            <span className="font-medium">Personal — just for me</span>
            <span className="block text-xs text-muted-foreground mt-1 space-y-0.5">
              <span className="flex items-center gap-1.5"><Icon icon={Lock} size="sm" /> Stored encrypted in {ws}'s vault.</span>
              <span className="flex items-center gap-1.5"><Icon icon={User} size="sm" /> Only agents you wake can use it.</span>
              <span className="flex items-center gap-1.5"><Icon icon={ShieldOff} size="sm" /> No other member of {ws} can use this connection.</span>
              <span className="flex items-center gap-1.5"><Icon icon={Undo2} size="sm" /> Disconnect anytime from your account page.</span>
            </span>
          </span>
          <Icon icon={ChevronRight} size="sm" className="mt-1 text-muted-foreground flex-shrink-0" />
        </Button>

        {/* Workspace — shares the installer's OWN account token, so it's a loud, acknowledged act. */}
        <Button
          variant="outline"
          onClick={() => onChoose('workspace', true)}
          className="w-full h-auto items-start justify-start gap-3 whitespace-normal text-left p-3"
        >
          <Icon icon={Building2} size="md" className="mt-0.5 text-muted-foreground flex-shrink-0" />
          <span className="flex-1 min-w-0">
            <span className="font-medium">Workspace — shared with all members</span>
            <span className="block text-xs text-muted-foreground mt-0.5">
              Every member and automated agent in {ws} can use it.
              <span className="block text-warning mt-1">
                ⚠ This uses YOUR account token — sharing it exposes your private data (e.g. repos/DMs) to all members and agents.
              </span>
            </span>
          </span>
          <Icon icon={ChevronRight} size="sm" className="mt-1 text-muted-foreground flex-shrink-0" />
        </Button>
      </CardContent>
      <CardFooter className="justify-end">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
      </CardFooter>
    </Card>
  )
}
