// 🟦 PRESENTATION — Admin-key one-shot mint modal (OpenAI today, future
// derivers reuse the pattern).
//
// Drives POST /v1/workspaces/:id/connectors/openai/derive {
//   authMode: 'wif_admin_minted',
//   payload: { adminKey, projectName? },
// }.
//
// The one-shot guarantee is the load-bearing UX claim: the admin key is
// used ONCE — by the backend deriver — to mint a per-workspace project +
// service-account key. The svc-acct key persists in the vault; the admin
// key is dropped from memory and never logged/DB-written. We surface this
// in the body copy so the operator understands what they're authorising.
//
// LEAN note: when future derivers (Anthropic WIF, Vertex WIF) ship, each
// gets its own modal (different input fields). The SHARED submit shape
// (calling connectionsApi.derive) is small enough to inline rather than
// factor. If a third modal lands and the submit/error shape is verbatim
// across them, then factor a `useDeriveCredential(kind, authMode)` hook.

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, ShieldAlert } from 'lucide-react'
import { Icon, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Field, Input, Label } from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import { connectionsApi } from '../api/connectionsApi'
import { extractApiProblem } from '@/shared/api/extractError'

interface AdminKeyOneShotModalProps {
  workspaceId: string
  onClose: () => void
  onSuccess: () => void
}

export function AdminKeyOneShotModal({ workspaceId, onClose, onSuccess }: AdminKeyOneShotModalProps) {
  const qc = useQueryClient()
  const [adminKey, setAdminKey] = useState('')
  const [projectName, setProjectName] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const derive = useMutation({
    mutationFn: () =>
      connectionsApi.derive(workspaceId, 'openai', {
        authMode: 'wif_admin_minted',
        payload: {
          adminKey: adminKey.trim(),
          ...(projectName.trim() ? { projectName: projectName.trim() } : {}),
        },
      }),
    onSuccess: () => {
      setAdminKey('')
      setProjectName('')
      setFormError(null)
      qc.invalidateQueries({ queryKey: ['connectors', workspaceId] })
      onSuccess()
    },
    meta: { silentError: true },
    onError: (err) => {
      const { status, type, detail } = extractApiProblem(err, 'Mint failed.')
      if (status === 409) {
        setFormError('An active OpenAI service-account binding already exists for this workspace. Revoke it first to mint a new one.')
      } else if (type === 'invalid_credential') {
        setFormError(`That admin key was rejected by OpenAI. ${detail}`)
      } else if (type === 'invalid_input') {
        setFormError('Admin keys start with sk-admin-… (or sk-…). Double-check the value you pasted.')
      } else if (type === 'rate_limited') {
        setFormError('OpenAI rate-limited the mint request — try again in a moment.')
      } else if (type === 'provider_unreachable') {
        setFormError(`Couldn't reach OpenAI. ${detail}`)
      } else {
        setFormError(detail)
      }
    },
  })

  return (
    <Card role="dialog" aria-labelledby="admin-mint-title">
      <CardHeader>
        <CardTitle id="admin-mint-title" className="flex items-center gap-2">
          <Icon icon={ShieldAlert} size="md" />
          Mint a per-workspace OpenAI service account
        </CardTitle>
        <CardDescription>
          Nomik uses your admin key <strong>once</strong>, creates a new OpenAI project +
          service-account key scoped to this workspace, then <strong>forgets the admin key</strong>.
          The resulting <span className="font-mono">sk-svcacct-…</span> key is what your fleet uses
          — admin authority never persists on Nomik's side.
          <br />
          <a
            href="https://platform.openai.com/settings/organization/admin-keys"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs underline mt-2 inline-block"
          >
            Create an admin key in the OpenAI dashboard →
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
          <Label htmlFor="admin-key">OpenAI admin key</Label>
          <Input
            id="admin-key"
            type="password"
            value={adminKey}
            onChange={(e) => setAdminKey(e.target.value)}
            placeholder="sk-admin-…"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Held in memory only while Nomik calls the OpenAI Admin API. Not logged, not stored.
          </p>
        </Field>

        <Field>
          <Label htmlFor="project-name">
            Project name <span className="text-muted-foreground font-normal">(optional)</span>
          </Label>
          <Input
            id="project-name"
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
            placeholder={`nomik-ws-…`}
            autoComplete="off"
            spellCheck={false}
            disabled={derive.isPending}
          />
          <p className="text-xs text-muted-foreground">
            Defaults to <span className="font-mono">nomik-ws-&lt;workspace-id&gt;</span>. Shows up in your
            OpenAI organisation dashboard so you can audit / revoke per workspace.
          </p>
        </Field>
      </CardContent>
      <CardFooter className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={derive.isPending}>
          Cancel
        </Button>
        <Button
          variant="default"
          onClick={() => {
            if (!adminKey.trim()) {
              setFormError('Paste your OpenAI admin key first.')
              return
            }
            derive.mutate()
          }}
          disabled={derive.isPending}
        >
          {derive.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
          Mint service account
        </Button>
      </CardFooter>
    </Card>
  )
}
