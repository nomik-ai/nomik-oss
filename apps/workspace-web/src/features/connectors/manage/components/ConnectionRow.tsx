// 🟦 PRESENTATION — Active binding row in the IntegrationsIndex.
//
// One row per ConnectorBinding. Shows kind + auth mode + status + tier +
// last-validated timestamp + a revoke button (with confirm dialog). Revoke
// hits DELETE /v1/workspaces/:id/connectors/:bindingId; the row stays as
// status='revoked' in history but disappears from the index (the backend
// listForWorkspace already filters revoked).

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Building2, Loader2, Trash2, UserRound, Zap } from 'lucide-react'
import { Icon, Button, Badge, cn } from '@nomik/ui'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import { connectionsApi, type ConnectorBinding } from '../api/connectionsApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useFormatters } from '@/shared/intl'

const KIND_LABEL: Record<string, string> = {
  anthropic: 'Anthropic Claude',
  openai: 'OpenAI',
  google: 'Google Gemini',
  google_workspace: 'Google Workspace',
  stripe: 'Stripe',
  slack: 'Slack',
  github: 'GitHub',
}

const AUTH_MODE_LABEL: Record<string, string> = {
  oauth: 'OAuth',
  api_key: 'API key',
  inbound_webhook: 'Webhook',
  subscription: 'Subscription',
  wif: 'Federation',
  wif_admin_minted: 'Admin-minted',
  vertex_wif: 'Vertex federation',
  google_dwd: 'Company-wide',
}

interface ConnectionRowProps {
  workspaceId: string
  binding: ConnectorBinding
  /** Open the inbound-triggers panel for this binding. Set only when the
   *  connector has a webhook surface. The Connected list is the control panel
   *  for an active integration — triggers + revoke live here, not on the card. */
  onShowTriggers?: () => void
  /** Open the binding detail peek (the info area becomes clickable). */
  onOpen?: () => void
}

export function ConnectionRow({ workspaceId, binding, onShowTriggers, onOpen }: ConnectionRowProps) {
  const fmt = useFormatters()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const revoke = useMutation({
    mutationFn: () => connectionsApi.revoke(workspaceId, binding.id),
    onSuccess: () => {
      setOpen(false)
      setError(null)
      // Both the bindings list and the catalog (the "Connected" badge state
      // is derived from bindings; invalidating both keeps the UI honest).
      qc.invalidateQueries({ queryKey: ['connectors', workspaceId] })
    },
    meta: { silentError: true },
    onError: (err) => setError(extractApiErrorMessage(err)),
  })

  const kindLabel = KIND_LABEL[binding.kind] ?? binding.kind
  const modeLabel = AUTH_MODE_LABEL[binding.authMode] ?? binding.authMode

  return (
    <li className="flex items-center justify-between gap-4 py-3">
      <div
        className={cn('min-w-0 rounded-md', onOpen && 'cursor-pointer transition-colors hover:bg-muted/30')}
        onClick={onOpen}
        role={onOpen ? 'button' : undefined}
        tabIndex={onOpen ? 0 : undefined}
        onKeyDown={onOpen ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } } : undefined}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-medium">{kindLabel}</span>
          <Badge variant="outline">{modeLabel}</Badge>
          {/* CONNECTOR-PRINCIPAL-BINDING §11.3 — scope chip by ICON + TEXT (never colour alone,
              WCAG 1.4.1). Personal = bound to one member; Workspace = shared by all. */}
          {binding.boundPrincipalId ? (
            <Badge variant="secondary" className="gap-1" aria-label="Personal connection — bound to one member">
              <Icon icon={UserRound} size="sm" /> Personal{binding.label ? ` · ${binding.label}` : ''}
            </Badge>
          ) : (
            <Badge variant="outline" className="gap-1 text-muted-foreground" aria-label="Workspace connection — shared by all members">
              <Icon icon={Building2} size="sm" /> Workspace
            </Badge>
          )}
          {binding.status === 'broken' && (
            <Badge variant="destructive" aria-label="Connection is broken">
              Broken
            </Badge>
          )}
          {binding.status === 'pending' && (
            <Badge variant="secondary">Pending</Badge>
          )}
          {binding.tierDetected && (
            <span className="text-xs text-muted-foreground">{binding.tierDetected}</span>
          )}
        </div>
        {binding.lastValidatedAt && (
          <div className="text-xs text-muted-foreground mt-0.5">
            Validated {fmt.instant(binding.lastValidatedAt)}
            {binding.lastUsedAt && ` · last used ${fmt.instant(binding.lastUsedAt)}`}
          </div>
        )}
      </div>

      <div className="flex items-center gap-1 flex-shrink-0">
        {onShowTriggers && (
          <Button variant="ghost" size="sm" onClick={onShowTriggers} className="gap-1.5 text-xs">
            <Icon icon={Zap} size="sm" /> Triggers
          </Button>
        )}
        <AlertDialog
          open={open}
          onOpenChange={(next) => {
            if (revoke.isPending) return
            setOpen(next)
            if (!next) setError(null)
          }}
        >
          <AlertDialogTrigger asChild>
          <Button variant="ghost" size="sm" aria-label={`Revoke ${kindLabel}`}>
            <Icon icon={Trash2} size="sm" className="text-destructive" />
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-destructive">
              <Icon icon={AlertTriangle} size="md" /> Revoke {kindLabel} ({modeLabel})?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Agents using this credential will stop working immediately. For LLM connections, your
              fleet will go dormant if this is the last active LLM provider on the workspace.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoke.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); if (!revoke.isPending) revoke.mutate() }}
              disabled={revoke.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {revoke.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />}
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
        </AlertDialog>
      </div>
    </li>
  )
}
