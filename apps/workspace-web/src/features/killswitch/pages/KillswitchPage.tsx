// 🟦 PRESENTATION — Killswitch UI (WS-ISO G23).
//
// Owner-gated emergency control: trip the kill-switch on a workspace and every
// agent-initiating / session-create route returns 503 until lifted. State syncs
// to workspace-web via the existing notifications channel (operators see a
// banner). Per PRODUCT-TRUST-AND-GOVERNANCE §kill-switch.

import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ShieldAlert, ShieldCheck } from 'lucide-react'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { killswitchApi } from '../api/killswitchApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, PageHeader, LoadingState, Spinner, StateBanner } from '@nomik/ui'
import { ActionControlCard } from '@nomik/ui/patterns'
import { Alert, AlertDescription } from '@nomik/ui'
import { useFormatters } from '@/shared/intl'

export function KillswitchPage() {
  const { currentWorkspace } = useWorkspaceStore()
  if (!currentWorkspace) {
    return (
      <Alert><AlertDescription>Select a workspace to manage its kill-switch.</AlertDescription></Alert>
    )
  }
  return <KillswitchBody workspaceId={currentWorkspace.id} />
}

function KillswitchBody({ workspaceId }: { workspaceId: string }) {
  const fmt = useFormatters()
  const qc = useQueryClient()
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['killswitch', workspaceId],
    queryFn: () => killswitchApi.get(workspaceId),
    refetchInterval: 10_000,
  })
  const [opError, setOpError] = useState<string | null>(null)

  const onErr = (err: unknown) => setOpError(extractApiErrorMessage(err))

  const trip = useMutation({
    mutationFn: (reason: string) => killswitchApi.set(workspaceId, reason),
    onSuccess: () => { setOpError(null); qc.invalidateQueries({ queryKey: ['killswitch', workspaceId] }) },
    meta: { silentError: true },
    onError: onErr,
  })

  const lift = useMutation({
    mutationFn: () => killswitchApi.clear(workspaceId),
    onSuccess: () => { setOpError(null); qc.invalidateQueries({ queryKey: ['killswitch', workspaceId] }) },
    meta: { silentError: true },
    onError: onErr,
  })

  if (isLoading) return <LoadingState block label="Loading kill-switch state…" />
  if (isError) {
    return (
      <StateBanner tone="error" title="Couldn't load kill-switch state" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: () => void refetch() }} />
    )
  }

  const active = data?.active ?? false

  return (
    <div className="space-y-6">
      <PageHeader
        icon={active ? ShieldAlert : ShieldCheck}
        title="Kill-switch"
        description="Emergency stop. While tripped, no new agent work runs in this workspace — every agent-initiating call returns 503. Members can still read."
      />

      {opError && <StateBanner tone="error" title="Operation failed" body={opError} />}

      {active ? (
        // T5: tripped-state Card reads as IRREVERSIBLE STATE, not as an error.
        // The doctrine: --consequential (magenta) = "human intervention required";
        // --negative (red) = "validation failed". A tripped kill-switch is the
        // former — a deliberate, consequential state that needs a deliberate lift.
        <Card className="border-consequential-border bg-surface-3 shadow-[var(--shadow-glow-consequential),inset_0_0_0_1px_var(--consequential-tint)]">
          <CardHeader>
            <CardTitle className="font-display text-consequential-ink" style={{ letterSpacing: '-0.01em' }}>
              Kill-switch is ACTIVE
            </CardTitle>
            <CardDescription>
              {data?.triggeredAt && <>Tripped {fmt.instant(data.triggeredAt)}. </>}
              {data?.reason ? <>Reason: <span className="font-medium">{data.reason}</span></> : 'No reason given.'}
              {data?.triggeredBy && <> · Triggered by {data.triggeredBy}</>}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {/* Lift = the routine return-to-normal action. Default (cyan, no glow)
                so the only glow on this view is the magenta "tripped" state above —
                respects the "two glows max" rule. */}
            <Button
              onClick={() => lift.mutate()}
              disabled={lift.isPending}
            >
              {lift.isPending && <Spinner size="sm" />}
              Lift kill-switch
            </Button>
          </CardContent>
        </Card>
      ) : (
        <ActionControlCard
          title="Trip the kill-switch"
          blastRadius="workspace · all agents · immediate · members keep read access"
          icon={ShieldAlert}
          description={
            <>
              Use when a workspace is misbehaving — runaway cost, suspicious activity, customer-data
              incident. The reason is recorded in the audit log.
            </>
          }
          requiresReason
          reasonPlaceholder="e.g. Investigating a spike in egress; pause agents until I've reviewed the logs."
          confirmLabel="Trip kill-switch"
          tone="consequential"
          onConfirm={(reason) => trip.mutate(reason ?? '')}
          busy={trip.isPending}
        />
      )}
    </div>
  )
}
