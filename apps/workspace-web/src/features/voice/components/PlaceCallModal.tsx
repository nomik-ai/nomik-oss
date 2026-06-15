// 🟦 PRESENTATION — Place-an-outbound-call modal.
//
// Drives POST /v1/calls { to, agent_id, voice_number_id, from? } → 202.
// Outbound requires the chosen number to have an outbound carrier trunk
// (LIVEKIT_OUTBOUND_SIP_ADDRESS configured server-side) — otherwise the backend
// returns 422 VOICE_NO_OUTBOUND_TRUNK, which we surface inline.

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
import { usePlaceCall } from '../hooks/useVoice'
import { extractApiProblem } from '@/shared/api/extractError'
import type { VoiceNumber } from '../api/voiceApi'
import type { Agent } from '@/shared/types/agent'

interface PlaceCallModalProps {
  workspaceId: string
  numbers: VoiceNumber[]
  agents: Agent[]
  onClose: () => void
  onSuccess: () => void
}

const E164 = /^\+\d{10,15}$/

export function PlaceCallModal({ workspaceId, numbers, agents, onClose, onSuccess }: PlaceCallModalProps) {
  const place = usePlaceCall(workspaceId)
  const [to, setTo] = useState('')
  const [voiceNumberId, setVoiceNumberId] = useState('')
  const [agentId, setAgentId] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const activeNumbers = numbers.filter((n) => n.status === 'active')
  const numberOptions = activeNumbers.map((n) => ({
    value: n.id,
    label: n.label ? `${n.label} · ${n.e164}` : n.e164,
  }))
  const agentOptions = agents.map((a) => ({ value: a.id, label: a.name }))

  const submit = () => {
    setFormError(null)
    if (!E164.test(to.trim())) {
      setFormError('Enter the destination number in E.164 format, e.g. +14155550123.')
      return
    }
    if (!voiceNumberId) {
      setFormError('Select a number to call from.')
      return
    }
    if (!agentId) {
      setFormError('Select the agent that will handle the call.')
      return
    }
    place.mutate(
      { to: to.trim(), voice_number_id: voiceNumberId, agent_id: agentId },
      {
        onSuccess: () => {
          setTo('')
          setVoiceNumberId('')
          setAgentId('')
          onSuccess()
        },
        onError: (err) => {
          const { code, detail } = extractApiProblem(err, 'Could not place the call.')
          if (code === 'voice_no_outbound_trunk') {
            setFormError(
              'This number has no outbound trunk. Outbound calling needs a carrier termination address configured on the server (LIVEKIT_OUTBOUND_SIP_ADDRESS).',
            )
          } else {
            setFormError(detail)
          }
        },
      },
    )
  }

  const noNumbers = activeNumbers.length === 0
  const noAgents = agents.length === 0

  return (
    <Card role="dialog" aria-labelledby="place-call-title">
      <CardHeader>
        <CardTitle id="place-call-title">Place an outbound call</CardTitle>
        <CardDescription>
          Dial a number from one of your provisioned lines. The chosen agent joins the call to
          speak with the recipient.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {formError && (
          <Alert variant="destructive">
            <AlertDescription>{formError}</AlertDescription>
          </Alert>
        )}
        {(noNumbers || noAgents) && (
          <Alert>
            <AlertDescription>
              {noNumbers
                ? 'Provision an active number before placing calls.'
                : 'Create an agent before placing calls.'}
            </AlertDescription>
          </Alert>
        )}

        <Field>
          <Label htmlFor="call-to">Call to (E.164)</Label>
          <Input
            id="call-to"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            placeholder="+14155550123"
            autoComplete="off"
            spellCheck={false}
            disabled={place.isPending}
          />
        </Field>

        <Field>
          <Label htmlFor="call-from">Call from</Label>
          <SimpleSelect
            id="call-from"
            placeholder="Select a number"
            options={numberOptions}
            value={voiceNumberId}
            onValueChange={setVoiceNumberId}
            disabled={place.isPending || noNumbers}
          />
        </Field>

        <Field>
          <Label htmlFor="call-agent">Agent</Label>
          <SimpleSelect
            id="call-agent"
            placeholder="Select an agent"
            options={agentOptions}
            value={agentId}
            onValueChange={setAgentId}
            disabled={place.isPending || noAgents}
          />
        </Field>
      </CardContent>
      <CardFooter className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={place.isPending}>
          Cancel
        </Button>
        <Button variant="default" onClick={submit} disabled={place.isPending || noNumbers || noAgents}>
          {place.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
          Place call
        </Button>
      </CardFooter>
    </Card>
  )
}
