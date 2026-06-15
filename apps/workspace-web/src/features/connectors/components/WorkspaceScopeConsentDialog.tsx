// Consent before workspace-scoping a user-token connector that an AGENT raised.
//
// When Nomik suggests Gmail (or another user-token kind) for a recipe, the agent
// will USE it — including in an unattended scheduled workflow, which can only use
// a SHARED workspace binding, never a member's personal token (D-CPB-19). So the
// agent-raised connect must be workspace-scoped. That shares YOUR account token
// with the workspace's agents, so the backend demands loud consent (a 412 unless
// acknowledgedSharePersonalAccount=true). This dialog IS that consent: on accept
// we start OAuth with bindingScope:'workspace' + the acknowledgment, then open
// the provider popup. Decline → connect personal from Manage instead (no recipe).

import { useState } from 'react'
import { Building2, Loader2 } from 'lucide-react'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Icon,
} from '@nomik/ui'
import { startOauth } from '../api/connectorActionsApi'

interface Props {
  displayName: string
  /** The producer-declared oauth/start path from the card.connect action. */
  oauthPath: string
  onClose: () => void
}

export function WorkspaceScopeConsentDialog({ displayName, oauthPath, onClose }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const connectShared = async () => {
    setBusy(true); setError(null)
    try {
      const { redirectUrl } = await startOauth(oauthPath, {
        bindingScope: 'workspace',
        acknowledgedSharePersonalAccount: true,
      })
      window.open(redirectUrl, 'nomik-oauth', 'popup,width=560,height=720')
      onClose()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <AlertDialog open onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <Icon icon={Building2} size="sm" /> Connect {displayName} for the workspace?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-sm">
              <p>
                This recipe runs on a schedule, with no one watching — so an agent needs to use
                {' '}{displayName} <strong>on its own</strong>. That requires a <strong>shared workspace</strong> connection,
                not a personal one.
              </p>
              <p className="text-muted-foreground">
                Connecting here means the workspace’s agents can act through your {displayName} account
                (e.g. draft and send email) as part of this automation. You can disconnect anytime.
              </p>
              <p className="text-muted-foreground">
                Want it just for yourself instead? Cancel and connect {displayName} as <em>Personal</em> from
                Manage → Connectors — the recipe’s scheduled run won’t use it, but you keep it private.
              </p>
              {error ? <p className="text-destructive">{error}</p> : null}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} onClick={onClose}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(e) => { e.preventDefault(); void connectShared() }}
          >
            {busy ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Icon icon={Building2} size="sm" className="mr-2" />}
            Connect for the workspace
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
