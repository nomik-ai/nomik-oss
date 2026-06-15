// 🟦 PRESENTATION — Paste-an-API-key / paste-tokens modal.
//
// Drives POST /v1/workspaces/:id/connectors/:kind/connections {
//   authMode: 'api_key', payload: { <per-kind fields> }
// }.
//
// Per-kind field shape lives in @nomik/widgets/connectors/pasteConfig so
// workspace-web's chat-inline modal renders the same fields when a
// card.connect (cta.mode === 'api_key') is clicked. Add a new api_key kind
// THERE, not here — both surfaces pick it up automatically.
//
// The backend validates live (5s test-call) before persisting. Failure modes
// surface inline. Per D52: banned (kind, authMode) pairs (anthropic+sub,
// google+sub) are structurally impossible — UI only sends api_key here.

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Field, Input, Label } from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import { KIND_DETAILS } from '@nomik/widgets/connectors/pasteConfig'
import { isFeLlmKind } from '@nomik/widgets/connectors/llmProviders'
import { connectionsApi, type ConnectorKind } from '../api/connectionsApi'
import { extractApiProblem } from '@/shared/api/extractError'

interface ApiKeyPasteModalProps {
  workspaceId: string
  kind: ConnectorKind
  onClose: () => void
  onSuccess: () => void
}

export function ApiKeyPasteModal({ workspaceId, kind, onClose, onSuccess }: ApiKeyPasteModalProps) {
  const qc = useQueryClient()
  const details = KIND_DETAILS[kind]
  // Field values are kept in a per-name dict so the modal renders N inputs
  // without N useState hooks. Empty string is the initial value for each.
  const initial: Record<string, string> = {}
  for (const f of details?.fields ?? []) initial[f.name] = ''
  const [values, setValues] = useState<Record<string, string>>(initial)
  const [formError, setFormError] = useState<string | null>(null)

  const create = useMutation({
    mutationFn: () => {
      // Trim every value before submit; backend validators are strict on
      // leading/trailing whitespace.
      const payload: Record<string, string> = {}
      for (const f of details?.fields ?? []) payload[f.name] = (values[f.name] ?? '').trim()
      return connectionsApi.create(workspaceId, kind, { authMode: 'api_key', payload })
    },
    onSuccess: () => {
      setValues(initial)
      setFormError(null)
      qc.invalidateQueries({ queryKey: ['connectors', workspaceId] })
      const name = details?.displayName ?? kind
      if (isFeLlmKind(kind)) {
        // An LLM provider flips the workspace fleet from dormant → active; the
        // StuckAgentReconciler then brings every waiting agent online server-side
        // (event-driven, ms). Refresh the agents view now, and again after the
        // reconciler has had a beat, so the operator SEES the fleet come alive
        // instead of staring at stale "Waiting for provider" badges.
        qc.invalidateQueries({ queryKey: ['agents', workspaceId] })
        setTimeout(() => qc.invalidateQueries({ queryKey: ['agents', workspaceId] }), 4000)
        toast.success(`${name} connected`, { description: 'Bringing your agents online…' })
      } else {
        toast.success(`${name} connected`)
      }
      onSuccess()
    },
    meta: { silentError: true },
    onError: (err) => {
      const { status, type, detail } = extractApiProblem(err, 'Validation failed.')
      const name = details?.displayName ?? kind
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

  if (!details) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{`Paste flow not supported for kind '${kind}'.`}</AlertDescription>
      </Alert>
    )
  }

  const allFilled = details.fields.every((f) => f.optional || (values[f.name] ?? '').trim().length > 0)

  return (
    <Card role="dialog" aria-labelledby="paste-modal-title">
      <CardHeader>
        <CardTitle id="paste-modal-title">Connect {details.displayName}</CardTitle>
        <CardDescription>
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
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {formError && (
          <Alert variant="destructive">
            <AlertDescription>{formError}</AlertDescription>
          </Alert>
        )}
        {details.fields.map((f) => (
          <Field key={f.name}>
            <Label htmlFor={`paste-field-${f.name}`}>{f.label}</Label>
            <Input
              id={`paste-field-${f.name}`}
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
      </CardContent>
      <CardFooter className="flex justify-end gap-2">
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
          disabled={create.isPending}
        >
          {create.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
          Validate &amp; save
        </Button>
      </CardFooter>
    </Card>
  )
}
