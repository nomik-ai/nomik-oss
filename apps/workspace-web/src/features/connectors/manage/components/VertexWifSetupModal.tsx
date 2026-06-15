// 🟦 PRESENTATION — Google Vertex Workload Identity Federation setup modal
// (Phase 5c — 3rd CredentialDeriver UI).
//
// Drives POST /v1/workspaces/:id/connectors/google/derive {
//   authMode: 'vertex_wif',
//   payload: { gcpProjectId, workloadIdentityPool, serviceAccountEmail, audience? },
// }.
//
// Customer-side setup (one-time, in their own GCP project):
//   1. Create a Workload Identity Pool + Provider that trusts Nomik's OIDC
//      issuer (the JWKS endpoint accounts-api serves).
//   2. Create a service account with `roles/aiplatform.user` (Vertex
//      inference). The runtime will impersonate this SA on every session.
//   3. Grant the WIP the right to impersonate that SA
//      (`roles/iam.workloadIdentityUser` on the SA, principal derived from
//      the pool's attribute mapping — typically the workspace_id).
//   4. Paste the pool's full provider URL + SA email here.
//
// LEAN note: same submit shape as AnthropicWifSetupModal — the abstraction
// is now justified (3 callers: OpenAI admin-mint, Anthropic WIF, Vertex
// WIF). A future `useDeriveCredential(kind, authMode)` hook could collapse
// the three modals' shared submit + error-mapping into one — but each
// modal's field set is genuinely different, so the LEAN move is to keep
// them as siblings and not over-factor.

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, Cloud } from 'lucide-react'
import { Icon, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Field, Input, Label } from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import { connectionsApi } from '../api/connectionsApi'
import { extractApiProblem } from '@/shared/api/extractError'

interface VertexWifSetupModalProps {
  workspaceId: string
  onClose: () => void
  onSuccess: () => void
}

export function VertexWifSetupModal({ workspaceId, onClose, onSuccess }: VertexWifSetupModalProps) {
  const qc = useQueryClient()
  const [gcpProjectId, setGcpProjectId] = useState('')
  const [workloadIdentityPool, setWorkloadIdentityPool] = useState('')
  const [serviceAccountEmail, setServiceAccountEmail] = useState('')
  const [audience, setAudience] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const derive = useMutation({
    mutationFn: () =>
      connectionsApi.derive(workspaceId, 'google', {
        authMode: 'vertex_wif',
        payload: {
          gcpProjectId: gcpProjectId.trim(),
          workloadIdentityPool: workloadIdentityPool.trim(),
          serviceAccountEmail: serviceAccountEmail.trim(),
          ...(audience.trim() ? { audience: audience.trim() } : {}),
        },
      }),
    onSuccess: () => {
      setGcpProjectId('')
      setWorkloadIdentityPool('')
      setServiceAccountEmail('')
      setAudience('')
      setFormError(null)
      qc.invalidateQueries({ queryKey: ['connectors', workspaceId] })
      onSuccess()
    },
    meta: { silentError: true },
    onError: (err) => {
      const { status, detail } = extractApiProblem(err, 'Setup failed.')
      if (status === 409) {
        setFormError('An active Vertex WIF binding already exists for this workspace. Revoke it first to reconfigure.')
      } else {
        setFormError(detail)
      }
    },
  })

  return (
    <Card role="dialog" aria-labelledby="vertex-wif-title">
      <CardHeader>
        <CardTitle id="vertex-wif-title" className="flex items-center gap-2">
          <Icon icon={Cloud} size="md" />
          Set up Vertex AI Workload Identity Federation
        </CardTitle>
        <CardDescription>
          For customers running Gemini inference in their own GCP project. The runtime signs a
          short-lived assertion per session; Google STS verifies it against your Workload Identity
          Pool, then impersonates your service account — usage shows up in YOUR GCP billing under
          YOUR project, with optional <span className="font-mono">labels</span> for per-workspace
          cost attribution.
          <br />
          <a
            href="https://cloud.google.com/iam/docs/workload-identity-federation-with-other-providers"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs underline mt-2 inline-block"
          >
            Google WIF docs →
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
          <Label htmlFor="gcp-project-id">GCP project ID</Label>
          <Input
            id="gcp-project-id"
            value={gcpProjectId}
            onChange={(e) => setGcpProjectId(e.target.value)}
            placeholder="my-prod-project"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Your GCP project ID (not the number). Billed for Vertex usage; visible in your GCP
            console.
          </p>
        </Field>

        <Field>
          <Label htmlFor="wip-url">Workload Identity Pool Provider URL</Label>
          <Input
            id="wip-url"
            type="url"
            value={workloadIdentityPool}
            onChange={(e) => setWorkloadIdentityPool(e.target.value)}
            placeholder="https://iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/nomik/providers/nomik-oidc"
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Full resource URL of the WIP Provider you created in your GCP project. This IS the{' '}
            <span className="font-mono">aud</span> claim the assertion will use.
          </p>
        </Field>

        <Field>
          <Label htmlFor="sa-email">Service account email</Label>
          <Input
            id="sa-email"
            type="email"
            value={serviceAccountEmail}
            onChange={(e) => setServiceAccountEmail(e.target.value)}
            placeholder="vertex-runtime@my-prod-project.iam.gserviceaccount.com"
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Service account the runtime impersonates per-session. Needs{' '}
            <span className="font-mono">roles/aiplatform.user</span> (Vertex inference) +{' '}
            <span className="font-mono">roles/iam.workloadIdentityUser</span> bound from your WIP.
          </p>
        </Field>

        <Field>
          <Label htmlFor="audience">
            Audience override <span className="text-muted-foreground font-normal">(optional)</span>
          </Label>
          <Input
            id="audience"
            type="url"
            value={audience}
            onChange={(e) => setAudience(e.target.value)}
            placeholder="(defaults to the WIP Provider URL above)"
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Usually the WIP Provider URL IS the audience. Override only if you set up the pool
            against a different audience.
          </p>
        </Field>

        <Alert>
          <AlertDescription className="text-xs">
            Your WIP attribute mapping should expose <strong>subject = the workspace ID</strong> (the
            runtime stamps it on every assertion's <span className="font-mono">sub</span> claim).
            Bind <span className="font-mono">roles/iam.workloadIdentityUser</span> on the service
            account to the principal derived from that subject.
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
            if (!gcpProjectId.trim()) {
              setFormError('GCP project ID is required.')
              return
            }
            if (!workloadIdentityPool.trim()) {
              setFormError('Workload Identity Pool URL is required.')
              return
            }
            if (!serviceAccountEmail.trim()) {
              setFormError('Service account email is required.')
              return
            }
            derive.mutate()
          }}
          disabled={derive.isPending}
        >
          {derive.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
          Save federation config
        </Button>
      </CardFooter>
    </Card>
  )
}
