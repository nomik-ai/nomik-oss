// 🟦 PRESENTATION — Google Workspace company-wide (domain-wide delegation) setup.
//
// Drives POST /v1/workspaces/:id/connectors/google_workspace/derive {
//   authMode: 'google_dwd',
//   payload: { service_account_key, domain?, default_subject },
// }.
//
// Customer-side setup (one-time, by a Workspace SUPER-ADMIN):
//   1. Create a service account in your Google Cloud project + download a JSON key.
//   2. Admin Console → Security → API Controls → Domain-wide Delegation → Add new:
//      enter the SA's Client ID + the exact connector scopes
//      (gmail.send, gmail.modify, drive, calendar).
//   3. Pick a default mailbox the agents act as (e.g. agents@yourco.com).
//
// Sibling of VertexWifSetupModal (same submit + error-mapping shape); the field
// set differs (a pasted SA key, not a federation config) so it stays its own
// modal per the LEAN "don't over-factor" note there. The backend deriver
// TEST-IMPERSONATES the default mailbox before activating, so a mis-authorized
// SA surfaces here as a precondition error rather than failing silently later.

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, Building2 } from 'lucide-react'
import { Icon, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Field, Input, Label, Textarea } from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import { connectionsApi } from '../api/connectionsApi'
import { extractApiProblem } from '@/shared/api/extractError'

interface GoogleWorkspaceDwdSetupModalProps {
  workspaceId: string
  onClose: () => void
  onSuccess: () => void
}

export function GoogleWorkspaceDwdSetupModal({ workspaceId, onClose, onSuccess }: GoogleWorkspaceDwdSetupModalProps) {
  const qc = useQueryClient()
  const [serviceAccountKey, setServiceAccountKey] = useState('')
  const [defaultSubject, setDefaultSubject] = useState('')
  const [domain, setDomain] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const derive = useMutation({
    mutationFn: () =>
      connectionsApi.derive(workspaceId, 'google_workspace', {
        authMode: 'google_dwd',
        payload: {
          service_account_key: serviceAccountKey.trim(),
          default_subject: defaultSubject.trim(),
          ...(domain.trim() ? { domain: domain.trim() } : {}),
        },
      }),
    onSuccess: () => {
      setServiceAccountKey('')
      setDefaultSubject('')
      setDomain('')
      setFormError(null)
      qc.invalidateQueries({ queryKey: ['connectors', workspaceId] })
      onSuccess()
    },
    meta: { silentError: true },
    onError: (err) => {
      const { status, detail } = extractApiProblem(err, 'Setup failed.')
      if (status === 409) {
        setFormError('A company-wide Google Workspace connection already exists for this workspace. Revoke it first to reconfigure.')
      } else if (status === 412) {
        // The deriver's test-impersonation failed — surface Google's own error
        // (typically "unauthorized_client") so the admin can fix the grant.
        setFormError(`${detail} — check the Admin Console domain-wide-delegation authorization (Client ID + scopes) and that the default mailbox exists.`)
      } else {
        setFormError(detail)
      }
    },
  })

  return (
    <Card role="dialog" aria-labelledby="gw-dwd-title">
      <CardHeader>
        <CardTitle id="gw-dwd-title" className="flex items-center gap-2">
          <Icon icon={Building2} size="md" />
          Connect Google Workspace — whole company
        </CardTitle>
        <CardDescription>
          Connect your entire Google Workspace org once. A service account your super-admin
          authorizes can act across the company (Gmail · Calendar · Drive) — no per-user sign-in.
          We test it against your default mailbox before saving.
          <br />
          <a
            href="https://developers.google.com/identity/protocols/oauth2/service-account#delegatingauthority"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs underline mt-2 inline-block"
          >
            Google domain-wide delegation docs →
          </a>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {formError && (
          <Alert variant="destructive">
            <AlertDescription>{formError}</AlertDescription>
          </Alert>
        )}

        <Field>
          <Label htmlFor="gw-dwd-subject">Default mailbox</Label>
          <Input
            id="gw-dwd-subject"
            type="email"
            value={defaultSubject}
            onChange={(e) => setDefaultSubject(e.target.value)}
            placeholder="agents@yourcompany.com"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            A real mailbox in your domain that agents act as by default. We verify the service
            account can impersonate it before connecting.
          </p>
        </Field>

        <Field>
          <Label htmlFor="gw-dwd-sakey">Service account key (JSON)</Label>
          <Textarea
            id="gw-dwd-sakey"
            value={serviceAccountKey}
            onChange={(e) => setServiceAccountKey(e.target.value)}
            placeholder='{ "type": "service_account", "client_email": "…@….iam.gserviceaccount.com", "private_key": "-----BEGIN PRIVATE KEY-----\n…" }'
            rows={6}
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
            className="font-mono text-xs"
          />
          <p className="text-xs text-muted-foreground">
            Paste the full JSON key you downloaded for the service account. Stored encrypted in your
            workspace vault; never logged. Authorize its Client ID in Admin Console → Security → API
            Controls → Domain-wide Delegation for these scopes:{' '}
            <span className="font-mono">gmail.send, gmail.modify, drive, calendar</span>.
          </p>
        </Field>

        <Field>
          <Label htmlFor="gw-dwd-domain">
            Domain <span className="text-muted-foreground font-normal">(optional)</span>
          </Label>
          <Input
            id="gw-dwd-domain"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            placeholder="(defaults to the default mailbox's domain)"
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Your Workspace primary domain. Inferred from the default mailbox if left blank.
          </p>
        </Field>

        <Alert>
          <AlertDescription className="text-xs">
            Domain-wide delegation lets agents act as any user in your org. Start with a single
            service mailbox; per-employee impersonation + org-wide inbox watching roll out next.
            Every action the fleet takes is audited.
          </AlertDescription>
        </Alert>
      </CardContent>
      <CardFooter className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={derive.isPending}>
          Cancel
        </Button>
        <Button
          variant="default"
          onClick={() => {
            if (!defaultSubject.trim()) {
              setFormError('Default mailbox is required.')
              return
            }
            if (!serviceAccountKey.trim()) {
              setFormError('Service account key (JSON) is required.')
              return
            }
            derive.mutate()
          }}
          disabled={derive.isPending}
        >
          {derive.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
          Connect company-wide
        </Button>
      </CardFooter>
    </Card>
  )
}
