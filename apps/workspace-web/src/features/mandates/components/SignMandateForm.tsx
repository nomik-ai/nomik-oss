import { SignMandateForm as UISignMandateForm, type MandateFormSubmit } from '@nomik/ui'
import { useAgents } from '@/features/agents/manage/hooks/useAgents'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import type { SignMandateRequest } from '../types'

interface Props {
  onSign: (body: SignMandateRequest) => Promise<unknown>
  isSigning: boolean
  signError: unknown
  onDone: () => void
}

// Thin wrapper over the shared @nomik/ui SignMandateForm (one form, used by both
// console-web and workspace-web). Wires the agent roster + error extraction;
// closes the form on a successful sign (the shared form keeps it open on error
// so the operator can retry).
export function SignMandateForm({ onSign, isSigning, signError, onDone }: Props) {
  const { agents } = useAgents()
  return (
    <UISignMandateForm
      agents={agents.map((a) => ({ id: a.id, name: a.name }))}
      onSign={async (body: MandateFormSubmit) => {
        await onSign(body as SignMandateRequest)
        onDone()
      }}
      submitting={isSigning}
      errorMessage={signError ? extractApiErrorMessage(signError) : null}
      onCancel={onDone}
    />
  )
}
