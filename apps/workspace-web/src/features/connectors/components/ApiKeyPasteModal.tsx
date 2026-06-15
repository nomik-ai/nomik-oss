// 🟦 PRESENTATION — chat-inline paste-an-API-key modal.
//
// Opened when a `card.connect` widget's cta is clicked with mode === 'api_key'.
// Per the @nomik/widgets contract, the host renders the form; the producer
// supplies the target path in doc.actions[actionId] (we POST to THAT path,
// not a path we built client-side).
//
// Mirrors apps/console-web's ApiKeyPasteModal in behavior (same wire body,
// same error mapping), but uses workspace-web's Dialog primitive so the
// modal sits over the chat surface instead of inline in a settings page.
//
// Per-kind field catalog is shared via @nomik/widgets/connectors/pasteConfig
// so a new api_key connector lands once + appears in both surfaces.

import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Label,
} from '@nomik/ui'
import { KIND_DETAILS } from '@nomik/widgets/connectors/pasteConfig'
import { extractApiProblem } from '@/shared/api/extractError'
import { createConnection } from '../api/connectorActionsApi'
import { useConnectorActionStore } from '../stores/connectorActionStore'
import { WorkspaceScopeConsentDialog } from './WorkspaceScopeConsentDialog'

interface ApiKeyPasteModalProps {
  connector: string
  displayName: string
  targetPath: string
  onSuccess: () => void
  onClose: () => void
}

export function ApiKeyPasteModal({ connector, displayName, targetPath, onSuccess, onClose }: ApiKeyPasteModalProps) {
  const details = KIND_DETAILS[connector]
  const initial: Record<string, string> = {}
  for (const f of details?.fields ?? []) initial[f.name] = ''
  const [values, setValues] = useState<Record<string, string>>(initial)
  const [formError, setFormError] = useState<string | null>(null)

  const create = useMutation({
    mutationFn: () => {
      const payload: Record<string, string> = {}
      for (const f of details?.fields ?? []) payload[f.name] = (values[f.name] ?? '').trim()
      return createConnection(targetPath, { authMode: 'api_key', payload })
    },
    onSuccess: () => {
      setValues(initial)
      setFormError(null)
      onSuccess()
    },
    // The modal renders its own typed error states (409 / invalid_credential /
    // malformed_payload / rate_limited / provider_unreachable); opt out of the
    // global toast in App.tsx so the user doesn't see the message twice.
    meta: { silentError: true },
    onError: (err) => {
      const { status, type, detail } = extractApiProblem(err, 'Validation failed.')
      const name = details?.displayName ?? displayName
      if (status === 409) {
        setFormError(`This workspace already has an active ${name} binding. Revoke it first to swap credentials.`)
      } else if (type === 'invalid_credential') {
        setFormError(`Those credentials were rejected by ${name}. ${detail}`)
      } else if (type === 'malformed_payload') {
        setFormError(detail || 'One or more fields are malformed.')
      } else if (type === 'rate_limited') {
        setFormError(`${name} rate-limited the validation call — try again in a moment.`)
      } else if (type === 'provider_unreachable') {
        setFormError(`Couldn't reach ${name}. Check the workspace's outbound network.`)
      } else {
        setFormError(detail)
      }
    },
  })

  const allFilled = (details?.fields ?? []).every((f) => f.optional || (values[f.name] ?? '').trim().length > 0)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Connect {details?.displayName ?? displayName}</DialogTitle>
          {details && (
            <DialogDescription>
              {details.intro}
              <br />
              <a
                href={details.consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs underline mt-1 inline-block"
              >
                Open the {details.consoleLabel} →
              </a>
            </DialogDescription>
          )}
        </DialogHeader>

        {!details ? (
          // Connector has no api_key paste flow registered. This shouldn't
          // happen in practice (Nomik only suggests connectors from the
          // live catalog, and the chat handler only routes here when
          // cta.mode === 'api_key'), but we surface a clean message instead
          // of a blank form if the catalog drifts.
          <Alert variant="destructive">
            <AlertDescription>
              {`Paste flow not supported for connector '${connector}'. Open Integrations in Console to configure it.`}
            </AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-4 py-2">
            {formError && (
              <Alert variant="destructive">
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            )}
            {details.fields.map((f) => (
              <Field key={f.name}>
                <Label htmlFor={`ws-paste-field-${f.name}`}>{f.label}</Label>
                <Input
                  id={`ws-paste-field-${f.name}`}
                  type={f.type}
                  value={values[f.name] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                  placeholder={f.placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus={f === details.fields[0]}
                  disabled={create.isPending}
                />
                {f.help && <p className="text-xs text-muted-foreground">{f.help}</p>}
              </Field>
            ))}
            <p className="text-xs text-muted-foreground">
              Validated live with a {details.displayName} test call (5 s timeout). On success the
              credentials are encrypted in this workspace's vault — never visible again to anyone.
            </p>
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button
            variant="default"
            onClick={() => {
              if (!allFilled) {
                setFormError('Fill every field before submitting.')
                return
              }
              create.mutate()
            }}
            disabled={!details || create.isPending}
          >
            {create.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
            Validate &amp; save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Host that renders the active flow's modal. Mounted once at App.tsx so
 *  any MessageRow can fire useConnectorActionStore.getState().openPaste(...)
 *  without prop-drilling a callback through the chat tree. */
export function ConnectorActionHost() {
  const flow = useConnectorActionStore((s) => s.flow)
  const close = useConnectorActionStore((s) => s.close)
  if (!flow) return null
  if (flow.kind === 'paste') {
    return (
      <ApiKeyPasteModal
        connector={flow.connector}
        displayName={flow.displayName}
        targetPath={flow.target.path}
        onSuccess={close}
        onClose={close}
      />
    )
  }
  if (flow.kind === 'workspace-consent') {
    return (
      <WorkspaceScopeConsentDialog
        displayName={flow.displayName}
        oauthPath={flow.target.path}
        onClose={close}
      />
    )
  }
  return null
}
