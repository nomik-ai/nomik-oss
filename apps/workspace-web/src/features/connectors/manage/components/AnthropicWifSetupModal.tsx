// 🟦 PRESENTATION — Anthropic Workload Identity Federation setup modal
// (Phase 5b — 2nd CredentialDeriver UI, validating the modal-per-deriver
// pattern: same submit shape as AdminKeyOneShotModal, different fields).
//
// Drives POST /v1/workspaces/:id/connectors/anthropic/derive {
//   authMode: 'wif',
//   payload: { federationRuleId, issuerUrl?, audience? },
// }.
//
// Workflow split (customer side / Nomik side):
//   • Customer: creates a federation rule in their Anthropic org. Configures
//     issuer = Nomik's accounts-api host (we surface the default); subject
//     predicate = matches the workspace_id (we surface this requirement in
//     the help text); audience = api.anthropic.com/v1/oauth/token.
//   • Nomik: stores the rule reference + the config the runtime needs to
//     reproduce when signing assertions. Every session-create signs a fresh
//     ~5-min JWT with iss/sub/aud matching the customer's rule.
//
// LEAN note: when Vertex WIF + admin-key-mint-for-other-providers ship,
// each modal has its own form fields but the same submit shape (single
// POST to /derive, same error-mapping). If a 3rd modal lands and the
// submit verbatim repeats, factor a `useDeriveCredential(kind, authMode)`
// hook. Two modals is still under the "no abstraction until 3 callers"
// floor (the deriver registry itself is the abstraction layer).

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, ShieldCheck } from 'lucide-react'
import { Icon, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Field, Input, Label } from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import { connectionsApi } from '../api/connectionsApi'
import { extractApiProblem } from '@/shared/api/extractError'

interface AnthropicWifSetupModalProps {
  workspaceId: string
  onClose: () => void
  onSuccess: () => void
}

export function AnthropicWifSetupModal({ workspaceId, onClose, onSuccess }: AnthropicWifSetupModalProps) {
  const qc = useQueryClient()
  const [federationRuleId, setFederationRuleId] = useState('')
  const [issuerUrl, setIssuerUrl] = useState('')
  const [audience, setAudience] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const derive = useMutation({
    mutationFn: () =>
      connectionsApi.derive(workspaceId, 'anthropic', {
        authMode: 'wif',
        payload: {
          federationRuleId: federationRuleId.trim(),
          ...(issuerUrl.trim() ? { issuerUrl: issuerUrl.trim() } : {}),
          ...(audience.trim() ? { audience: audience.trim() } : {}),
        },
      }),
    onSuccess: () => {
      setFederationRuleId('')
      setIssuerUrl('')
      setAudience('')
      setFormError(null)
      qc.invalidateQueries({ queryKey: ['connectors', workspaceId] })
      onSuccess()
    },
    meta: { silentError: true },
    onError: (err) => {
      const { status, detail } = extractApiProblem(err, 'Setup failed.')
      if (status === 409) {
        setFormError('An active Anthropic federation binding already exists. Revoke it first to reconfigure.')
      } else {
        setFormError(detail)
      }
    },
  })

  return (
    <Card role="dialog" aria-labelledby="anthropic-wif-title">
      <CardHeader>
        <CardTitle id="anthropic-wif-title" className="flex items-center gap-2">
          <Icon icon={ShieldCheck} size="md" />
          Set up Anthropic Workload Identity Federation
        </CardTitle>
        <CardDescription>
          For customers who'd rather not paste a long-lived <span className="font-mono">sk-ant-api03-…</span>{' '}
          key. The runtime signs a short-lived assertion JWT per session;
          Anthropic verifies it against your federation rule + Nomik's JWKS
          and returns a 1-hour <span className="font-mono">sk-ant-oat01-…</span> token.
          <br />
          <a
            href="https://platform.claude.com/docs/en/manage-claude/workload-identity-federation"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs underline mt-2 inline-block"
          >
            Anthropic WIF docs →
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
          <Label htmlFor="federation-rule-id">Federation rule ID</Label>
          <Input
            id="federation-rule-id"
            value={federationRuleId}
            onChange={(e) => setFederationRuleId(e.target.value)}
            placeholder="wif-rule-…"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            The rule's ID in your Anthropic org. Stored for audit only — the runtime
            dispatches by iss/sub/aud, not by id.
          </p>
        </Field>

        <Field>
          <Label htmlFor="issuer-url">
            Issuer URL <span className="text-muted-foreground font-normal">(optional)</span>
          </Label>
          <Input
            id="issuer-url"
            type="url"
            value={issuerUrl}
            onChange={(e) => setIssuerUrl(e.target.value)}
            placeholder="https://accounts.nomik.com"
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            The <span className="font-mono">iss</span> claim. Defaults to Nomik's
            accounts host. MUST match your federation rule's expected issuer.
          </p>
        </Field>

        <Field>
          <Label htmlFor="audience">
            Audience <span className="text-muted-foreground font-normal">(optional)</span>
          </Label>
          <Input
            id="audience"
            type="url"
            value={audience}
            onChange={(e) => setAudience(e.target.value)}
            placeholder="https://api.anthropic.com/v1/oauth/token"
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            The <span className="font-mono">aud</span> claim. Defaults to Anthropic's
            OAuth token endpoint. Override only if the federation rule was set up
            against a different audience.
          </p>
        </Field>

        <Alert>
          <AlertDescription className="text-xs">
            Your federation rule should match <strong>subject = the workspace ID</strong> (the runtime
            stamps it on every assertion). The first fleet agent you run after setup will fail loud
            if the rule is misconfigured.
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
            if (!federationRuleId.trim()) {
              setFormError('Federation rule ID is required.')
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
