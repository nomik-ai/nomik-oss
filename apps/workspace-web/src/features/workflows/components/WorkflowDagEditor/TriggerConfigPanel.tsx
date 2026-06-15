// Trigger configuration strip — renders below the toolbar, keyed off the
// selected trigger kind. The config (source / cron / subject) edits live on
// spec.trigger; for `webhook` it also mints the PUBLIC signed hook URL via the
// createTrigger endpoint (workspaces-api migration 174) and reveals the URL +
// one-time secret. (#10 — the backend it drives shipped with the P0 ingress.)

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Callout, Field, Input, Label } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useFormatters } from '@/shared/intl'
import type { WorkflowSpec } from '../../api/types'
import { workflowsApi, type WorkflowTrigger } from '../../api/workflowsApi'

interface Props {
  workspaceId: string
  workflowId: string | null // null until the workflow is first saved
  spec: WorkflowSpec
  onSpecChange: (next: WorkflowSpec) => void
}

// Read a string field off the loose trigger config without widening the type.
function triggerField(spec: WorkflowSpec, key: string): string {
  const v = (spec.trigger as Record<string, unknown>)[key]
  return typeof v === 'string' ? v : ''
}

export function TriggerConfigPanel({ workspaceId, workflowId, spec, onSpecChange }: Props) {
  const fmt = useFormatters()
  const kind = spec.trigger.kind
  const [minting, setMinting] = useState(false)
  const [minted, setMinted] = useState<{ url: string; secret: string } | null>(null)
  const [triggers, setTriggers] = useState<WorkflowTrigger[]>([])
  const [revoking, setRevoking] = useState<string | null>(null)

  const setTrigger = (patch: Record<string, unknown>) =>
    onSpecChange({ ...spec, trigger: { ...spec.trigger, ...patch } })

  const refreshTriggers = useCallback(async () => {
    if (!workflowId) return
    try { setTriggers(await workflowsApi.listTriggers(workspaceId, workflowId)) }
    catch { /* non-fatal — the list is a convenience, minting still works */ }
  }, [workspaceId, workflowId])

  // Load existing triggers when a saved workflow's webhook/internal panel opens,
  // so a leaked URL can be revoked.
  useEffect(() => {
    if (workflowId && (kind === 'webhook' || kind === 'internal')) void refreshTriggers()
  }, [workflowId, kind, refreshTriggers])

  async function generateWebhookUrl() {
    if (!workflowId) return
    setMinting(true)
    try {
      const res = await workflowsApi.createTrigger(workspaceId, workflowId, {
        kind: 'webhook',
        source: triggerField(spec, 'source') || undefined,
      })
      if (res.webhookUrl && res.secret) setMinted({ url: res.webhookUrl, secret: res.secret })
      toast.success('Webhook URL generated', { description: 'Copy the secret now — it is shown only once.' })
      void refreshTriggers()
    } catch (err) {
      toast.error(extractApiErrorMessage(err))
    } finally {
      setMinting(false)
    }
  }

  async function revokeTrigger(triggerId: string) {
    if (!workflowId) return
    setRevoking(triggerId)
    try {
      await workflowsApi.deleteTrigger(workspaceId, workflowId, triggerId)
      if (minted) setMinted(null) // the just-minted secret is now dead too
      toast.success('Trigger revoked', { description: 'The public URL stops working immediately.' })
      void refreshTriggers()
    } catch (err) {
      toast.error(extractApiErrorMessage(err))
    } finally {
      setRevoking(null)
    }
  }

  if (kind === 'manual' || kind === 'agent_invoked') {
    return (
      <div className="border-b border-border bg-card/20 px-4 py-2 text-xs text-muted-foreground">
        {kind === 'manual'
          ? 'Manual trigger — run this workflow on demand with “Run now”.'
          : 'Agent-invoked — an agent starts this workflow via the workflow_run tool.'}
      </div>
    )
  }

  return (
    <div className="space-y-3 border-b border-border bg-card/20 px-4 py-3">
      {kind === 'webhook' ? (
        <>
          <Field>
            <Label htmlFor="trg-source" className="text-xs">
              Event to match <span className="text-muted-foreground">(optional — also catches connector events)</span>
            </Label>
            <Input
              id="trg-source"
              value={triggerField(spec, 'source')}
              onChange={(e) => setTrigger({ source: e.target.value })}
              placeholder="stripe.invoice.payment_failed"
            />
          </Field>
          <div className="flex items-center gap-3">
            <Button
              size="sm"
              variant="outline"
              onClick={generateWebhookUrl}
              disabled={!workflowId || minting}
              title={workflowId ? 'Mint a public signed webhook URL' : 'Save the workflow first'}
            >
              {minting ? 'Generating…' : 'Generate public webhook URL'}
            </Button>
            {!workflowId ? (
              <span className="text-xs text-muted-foreground">Save the workflow first to mint a URL.</span>
            ) : null}
          </div>
          {minted ? (
            <Callout variant="info" className="space-y-2 text-xs">
              <div className="flex items-center gap-2">
                <Badge>Webhook URL</Badge>
                <code className="min-w-0 flex-1 truncate">{minted.url}</code>
                <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(minted.url)}>Copy</Button>
              </div>
              <div className="flex items-center gap-2">
                <Badge variant="warning">Signing secret (once)</Badge>
                <code className="min-w-0 flex-1 truncate">{minted.secret}</code>
                <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(minted.secret)}>Copy</Button>
              </div>
              <p className="text-muted-foreground">
                Sign each delivery: <code>X-Nomik-Signature</code> = HMAC-SHA256 of <code>{'`${X-Nomik-Timestamp}.${rawBody}`'}</code> (hex).
              </p>
            </Callout>
          ) : null}
          {triggers.length > 0 ? (
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Active webhook URLs</Label>
              {triggers.map((t) => (
                <div key={t.id} className="flex items-center gap-2 text-xs">
                  <Badge variant="secondary">…{(t.webhookToken ?? t.id).slice(-8)}</Badge>
                  {t.matchSource ? <code className="truncate text-muted-foreground">{t.matchSource}</code> : null}
                  <span className="ml-auto text-muted-foreground">{fmt.instant(t.createdAt, { dateStyle: 'medium' })}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    disabled={revoking === t.id}
                    onClick={() => void revokeTrigger(t.id)}
                    title="Revoke this URL — use if the secret leaked"
                  >
                    {revoking === t.id ? 'Revoking…' : 'Revoke'}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      {kind === 'schedule' ? (
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <Label htmlFor="trg-cron" className="text-xs">Cron</Label>
            <Input
              id="trg-cron"
              value={triggerField(spec, 'cron')}
              onChange={(e) => setTrigger({ cron: e.target.value })}
              placeholder="0 9 * * 1-5"
            />
          </Field>
          <Field>
            <Label htmlFor="trg-tz" className="text-xs">Timezone</Label>
            <Input
              id="trg-tz"
              value={triggerField(spec, 'timezone')}
              onChange={(e) => setTrigger({ timezone: e.target.value })}
              placeholder="UTC"
            />
          </Field>
        </div>
      ) : null}

      {kind === 'internal' ? (
        <Field>
          <Label htmlFor="trg-subject" className="text-xs">NATS subject</Label>
          <Input
            id="trg-subject"
            value={triggerField(spec, 'subject')}
            onChange={(e) => setTrigger({ subject: e.target.value })}
            placeholder="t.${ws}.workflows.refund.dismissed"
          />
        </Field>
      ) : null}
    </div>
  )
}
