// 🟦 PRESENTATION — Phase E Console Triggers tab.
//
// Per-binding inbound-webhook control:
//   - Webhook URL the operator pastes into the provider's UI
//   - Signing-secret status (set / unset / rotating) + paste field
//   - Recent triggers timeline (audit_log feed, 50 entries)
//
// Lives inside the IntegrationsIndex's per-card detail flyout; routed by
// `bindingId + kind`. Pure React Query — no local state beyond the paste
// modal.

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Input, Tag } from '@nomik/ui'
import { connectionsApi, type ConnectorKind, type WebhookStatus } from '../api/connectionsApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useFormatters } from '@/shared/intl'

interface TriggersTabProps {
  workspaceId: string
  kind: ConnectorKind
  bindingId: string
  /** Display name shown above the URL preview. */
  displayName: string
}

export function TriggersTab({ workspaceId, kind, bindingId, displayName }: TriggersTabProps) {
  const fmt = useFormatters()
  const qc = useQueryClient()
  const [secretDraft, setSecretDraft] = useState('')
  const [rotateError, setRotateError] = useState<string | null>(null)
  const [copyHint, setCopyHint] = useState<string | null>(null)
  const [testFireResult, setTestFireResult] = useState<{ ok: boolean; message: string } | null>(null)

  const statusQ = useQuery({
    queryKey: ['triggers-status', workspaceId, kind, bindingId],
    queryFn: () => connectionsApi.webhookStatus(workspaceId, kind, bindingId),
    refetchInterval: 30_000,
  })

  const rotateM = useMutation({
    mutationFn: (secret: string) =>
      connectionsApi.registerWebhookSecret(workspaceId, kind, bindingId, secret),
    onSuccess: () => {
      setSecretDraft('')
      setRotateError(null)
      qc.invalidateQueries({ queryKey: ['triggers-status', workspaceId, kind, bindingId] })
    },
    meta: { silentError: true },
    onError: (err) => setRotateError(extractApiErrorMessage(err)),
  })

  const testFireM = useMutation({
    mutationFn: () => connectionsApi.testFire(workspaceId, kind, bindingId, { eventClass: 'routine' }),
    onSuccess: (data) => {
      setTestFireResult({
        ok: true,
        message: `Fired ${data.event_class} event ${data.provider_event_id.slice(0, 20)}…`,
      })
      // Recent triggers query will reflect the new audit row on next refetch.
      qc.invalidateQueries({ queryKey: ['triggers-status', workspaceId, kind, bindingId] })
      setTimeout(() => setTestFireResult(null), 6_000)
    },
    meta: { silentError: true },
    onError: (err) => {
      setTestFireResult({ ok: false, message: extractApiErrorMessage(err) })
      setTimeout(() => setTestFireResult(null), 8_000)
    },
  })

  const replayM = useMutation({
    mutationFn: (auditId: string) => connectionsApi.replayAuditEvent(workspaceId, auditId),
    onSuccess: (data) => {
      setTestFireResult({
        ok: true,
        message: `Replayed ${data.event_class} event as ${data.provider_event_id.slice(0, 20)}…`,
      })
      qc.invalidateQueries({ queryKey: ['triggers-status', workspaceId, kind, bindingId] })
      setTimeout(() => setTestFireResult(null), 6_000)
    },
    meta: { silentError: true },
    onError: (err) => {
      setTestFireResult({ ok: false, message: extractApiErrorMessage(err) })
      setTimeout(() => setTestFireResult(null), 8_000)
    },
  })

  const status: WebhookStatus | undefined = statusQ.data
  const isLoading = statusQ.isLoading

  const copyUrl = async () => {
    if (!status?.webhook_url) return
    try {
      await navigator.clipboard.writeText(status.webhook_url)
      setCopyHint('copied!')
      setTimeout(() => setCopyHint(null), 2_000)
    } catch {
      setCopyHint('copy failed — select + ⌘C')
    }
  }

  return (
    <div className="space-y-6 p-4">
      <header>
        <h3 className="text-sm font-semibold text-foreground">Inbound triggers · {displayName}</h3>
        <p className="text-xs text-muted-foreground mt-1">
          Webhook URL the provider sends events to. Paste it into {displayName}&apos;s webhook settings;
          paste the secret they give you back here so the platform can verify each delivery.
        </p>
      </header>

      {/* Webhook URL */}
      <section>
        <label className="text-xs uppercase tracking-wider text-muted-foreground">Webhook URL</label>
        <div className="mt-1 flex items-stretch gap-2">
          <Input
            readOnly
            size="sm"
            value={status?.webhook_url ?? (isLoading ? 'loading…' : 'unavailable')}
            className="flex-1 font-mono"
            onClick={(e) => (e.target as HTMLInputElement).select()}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={copyUrl}
            disabled={!status?.webhook_url}
          >
            {copyHint ?? 'Copy'}
          </Button>
        </div>
      </section>

      {/* Signing secret */}
      <section>
        <label className="text-xs uppercase tracking-wider text-muted-foreground">
          Signing secret
          {status?.secret_set ? (
            <Tag tone="success" className="ml-2">
              set · {status.secret_updated_at ? fmt.instant(status.secret_updated_at) : '—'}
            </Tag>
          ) : (
            <Tag tone="warning" className="ml-2">
              not set — receiver will return 412 until you paste it
            </Tag>
          )}
        </label>
        <div className="mt-1 flex items-stretch gap-2">
          <Input
            type="password"
            size="sm"
            placeholder={status?.secret_set ? 'Paste new secret to rotate' : 'Paste secret from provider'}
            value={secretDraft}
            onChange={(e) => setSecretDraft(e.target.value)}
            className="flex-1 font-mono"
          />
          <Button
            type="button"
            size="sm"
            variant="default"
            onClick={() => secretDraft.length >= 16 && rotateM.mutate(secretDraft)}
            disabled={secretDraft.length < 16 || rotateM.isPending}
          >
            {rotateM.isPending ? 'Saving…' : status?.secret_set ? 'Rotate' : 'Set secret'}
          </Button>
        </div>
        {rotateError && (
          <p className="mt-1 text-xs text-destructive">{rotateError}</p>
        )}
        {secretDraft.length > 0 && secretDraft.length < 16 && (
          <p className="mt-1 text-xs text-warning">Min 16 chars (provider's secret should already be longer).</p>
        )}
      </section>

      {/* Test fire — operator-initiated synthetic event. Validates the
          end-to-end binding without waiting for a real provider call. */}
      <section>
        <label className="text-xs uppercase tracking-wider text-muted-foreground">Validate end-to-end</label>
        <div className="mt-1 flex items-center gap-3">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => testFireM.mutate()}
            disabled={testFireM.isPending}
          >
            {testFireM.isPending ? 'Firing…' : 'Send test event'}
          </Button>
          <p className="text-xs text-muted-foreground">
            Fires a synthetic routine-class event through the full pipeline
            (publish → audit → runner → broker). The row appears below.
          </p>
        </div>
        {testFireResult && (
          <p className={`mt-2 text-xs ${testFireResult.ok ? 'text-success' : 'text-destructive'}`}>
            {testFireResult.message}
          </p>
        )}
      </section>

      {/* Recent triggers */}
      <section>
        <label className="text-xs uppercase tracking-wider text-muted-foreground">
          Recent deliveries
          {status && (
            <span className="ml-2 text-muted-foreground/70">({status.recent_triggers.length} of last 50)</span>
          )}
        </label>
        <div className="mt-1 overflow-hidden rounded-md border border-border">
          {isLoading ? (
            <div className="px-3 py-4 text-xs text-muted-foreground">loading…</div>
          ) : !status || status.recent_triggers.length === 0 ? (
            <div className="px-3 py-4 text-xs text-muted-foreground">
              No deliveries yet. Once the provider sends an event the platform will record it here.
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {status.recent_triggers.map((t) => {
                const canReplay = t.event_class !== null && t.outcome === 'delivered'
                return (
                  <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-xs">
                    <span className="text-muted-foreground font-mono w-44 shrink-0">
                      {fmt.instant(t.at)}
                    </span>
                    <span className={`inline-flex items-center rounded px-2 py-0.5 text-label-xs font-medium ${classChip(t.event_class)}`}>
                      {t.event_class ?? 'unknown'}
                    </span>
                    <span className={`inline-flex items-center rounded px-2 py-0.5 text-label-xs font-medium ${outcomeChip(t.outcome)}`}>
                      {t.outcome}
                    </span>
                    {t.source === 'manual' && (
                      <Tag tone="info">manual</Tag>
                    )}
                    <div className="ml-auto">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!canReplay || replayM.isPending}
                        onClick={() => replayM.mutate(t.id)}
                        title={
                          canReplay
                            ? 'Replay with synthetic payload (original bytes not stored)'
                            : 'Cannot replay (no event class or non-delivered outcome)'
                        }
                      >
                        Replay
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  )
}

function classChip(c: WebhookStatus['recent_triggers'][number]['event_class']): string {
  switch (c) {
    case 'approval':  return 'bg-destructive-tint text-destructive'
    case 'mention':   return 'bg-info-tint text-info'
    case 'threshold': return 'bg-warning-tint text-warning'
    case 'routine':   return 'bg-muted text-muted-foreground'
    default:          return 'bg-muted text-muted-foreground'
  }
}

function outcomeChip(o: WebhookStatus['recent_triggers'][number]['outcome']): string {
  switch (o) {
    case 'delivered':         return 'bg-success-tint text-success'
    case 'signature_invalid': return 'bg-destructive-tint text-destructive'
    case 'classify_error':    return 'bg-destructive-tint text-destructive'
    case 'publish_failed':    return 'bg-warning-tint text-warning'
    default:                  return 'bg-muted text-muted-foreground'
  }
}
