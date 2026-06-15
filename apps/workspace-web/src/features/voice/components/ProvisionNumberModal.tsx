// 🟦 PRESENTATION — Provision-a-voice-number modal.
//
// Drives POST /v1/voice/numbers {
//   connector_binding_id, e164, label?, default_agent_id?
// }.
//
// Mirrors features/connectors/ApiKeyPasteModal: a self-contained Card that the
// page mounts inside a transparent Dialog shell (backdrop + focus-trap + Esc).
// The default-agent select is set HERE at provision time — PR1 has no PATCH to
// change it on an existing number (see VoiceNumberController).

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Label,
  SimpleSelect,
} from '@nomik/ui'
import { useProvisionNumber, useVoiceBindings } from '../hooks/useVoice'
import { extractApiProblem } from '@/shared/api/extractError'
import type { Agent } from '@/shared/types/agent'

interface ProvisionNumberModalProps {
  workspaceId: string
  agents: Agent[]
  onClose: () => void
  onSuccess: () => void
}

// E.164 — same regex the controller's zod schema enforces (^\+\d{10,15}$).
const E164 = /^\+\d{10,15}$/

export function ProvisionNumberModal({ workspaceId, agents, onClose, onSuccess }: ProvisionNumberModalProps) {
  const bindings = useVoiceBindings(workspaceId)
  const provision = useProvisionNumber(workspaceId)

  const [e164, setE164] = useState('')
  const [label, setLabel] = useState('')
  const [bindingId, setBindingId] = useState('')
  const [defaultAgentId, setDefaultAgentId] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const bindingOptions = (bindings.data ?? []).map((b, i) => ({
    value: b.id,
    label: `LiveKit Voice · ${b.id.slice(0, 8)}${i === 0 ? '' : ` (${i + 1})`}`,
  }))

  const agentOptions = [
    { value: '__none__', label: 'No default agent' },
    ...agents.map((a) => ({ value: a.id, label: a.name })),
  ]

  const submit = () => {
    setFormError(null)
    if (!bindingId) {
      setFormError('Select a LiveKit Voice connection. Connect one under Integrations first.')
      return
    }
    if (!E164.test(e164.trim())) {
      setFormError('Enter a phone number in E.164 format, e.g. +14155550123.')
      return
    }
    provision.mutate(
      {
        connector_binding_id: bindingId,
        e164: e164.trim(),
        label: label.trim() || undefined,
        default_agent_id: defaultAgentId && defaultAgentId !== '__none__' ? defaultAgentId : undefined,
      },
      {
        onSuccess: () => {
          setE164('')
          setLabel('')
          setBindingId('')
          setDefaultAgentId('')
          onSuccess()
        },
        onError: (err) => {
          const { status, detail } = extractApiProblem(err, 'Provisioning failed.')
          if (status === 422) setFormError(detail || 'The number or connection was rejected.')
          else setFormError(detail)
        },
      },
    )
  }

  const noBindings = !bindings.isLoading && bindingOptions.length === 0

  return (
    <Card role="dialog" aria-labelledby="provision-number-title">
      <CardHeader>
        <CardTitle id="provision-number-title">Provision a phone number</CardTitle>
        <CardDescription>
          Bind a phone number to a LiveKit Voice connection. Inbound calls to this number reach the
          assigned agent; the same number can place outbound calls.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {formError && (
          <Alert variant="destructive">
            <AlertDescription>{formError}</AlertDescription>
          </Alert>
        )}
        {noBindings && (
          <Alert>
            <AlertDescription>
              No active LiveKit Voice connection in this workspace. Connect one under Integrations,
              then provision a number here.
            </AlertDescription>
          </Alert>
        )}

        <Field>
          <Label htmlFor="provision-binding">LiveKit Voice connection</Label>
          <SimpleSelect
            id="provision-binding"
            placeholder={bindings.isLoading ? 'Loading connections…' : 'Select a connection'}
            options={bindingOptions}
            value={bindingId}
            onValueChange={setBindingId}
            disabled={provision.isPending || noBindings}
          />
        </Field>

        <Field>
          <Label htmlFor="provision-e164">Phone number (E.164)</Label>
          <Input
            id="provision-e164"
            value={e164}
            onChange={(e) => setE164(e.target.value)}
            placeholder="+14155550123"
            autoComplete="off"
            spellCheck={false}
            disabled={provision.isPending}
          />
          <p className="text-xs text-muted-foreground">Country code + number, no spaces. E.g. +14155550123.</p>
        </Field>

        <Field>
          <Label htmlFor="provision-label">Label (optional)</Label>
          <Input
            id="provision-label"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Support line"
            autoComplete="off"
            disabled={provision.isPending}
          />
        </Field>

        <Field>
          <Label htmlFor="provision-agent">Default agent (optional)</Label>
          <SimpleSelect
            id="provision-agent"
            placeholder="No default agent"
            options={agentOptions}
            value={defaultAgentId}
            onValueChange={setDefaultAgentId}
            disabled={provision.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Inbound calls route to this agent. Can only be set at provision time in this release.
          </p>
        </Field>
      </CardContent>
      <CardFooter className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={provision.isPending}>
          Cancel
        </Button>
        <Button variant="default" onClick={submit} disabled={provision.isPending || noBindings}>
          {provision.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
          Provision number
        </Button>
      </CardFooter>
    </Card>
  )
}
