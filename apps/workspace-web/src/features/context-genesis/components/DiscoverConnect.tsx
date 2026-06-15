import { Button, Card, Icon, cn } from '@nomik/ui'
import { Plug, Link2, AlertTriangle, ArrowRight, Check } from 'lucide-react'
import type { SaasTool } from '../lib/types'

// Context Genesis (B4 · G5b) — discover & connect, the context flywheel. The sweep found the tools you
// pay for — nearly free from the scan. ACTIVE tools you can connect (the seed → connection → deeper
// context: Stripe → live MRR, not just email crumbs); DORMANT ones are "still charging you?" wins on
// their own. Connecting enriches the matching context (a grows delta). Presentational — the page wires
// the connect handler (POST /context/connect-more) so /__preview renders it offline.

interface DiscoverConnectProps {
  tools: SaasTool[]
  connectedKinds: Set<string>
  connecting?: string | null
  onConnect: (tool: SaasTool) => void
  onContinue: () => void
}

export function DiscoverConnect({ tools, connectedKinds, connecting, onConnect, onContinue }: DiscoverConnectProps) {
  const active = tools.filter((t) => t.status === 'active')
  const dormant = tools.filter((t) => t.status === 'dormant')
  return (
    <Card className="mx-auto w-full max-w-2xl p-6">
      <div className="flex items-center gap-2">
        <Icon icon={Plug} size="sm" className="text-brand-ink" aria-hidden="true" />
        <h1 className="text-xl font-bold text-foreground">You pay for {tools.length} tool{tools.length === 1 ? '' : 's'} — I found them in your inbox</h1>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">Connect one and its context grows from email crumbs to live data.</p>

      {tools.length === 0 ? (
        <Card padding="none" className="mt-4 p-8 text-center">
          <p className="text-sm text-foreground">No subscriptions found yet.</p>
          <p className="mt-1 text-sm text-muted-foreground">As the sweep widens, the tools you pay for surface here to connect.</p>
        </Card>
      ) : (
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Group title="active — you use these">
            {active.length === 0 ? <Empty>none yet</Empty> : active.map((t) => (
              <ToolRow key={t.domain} tool={t} connected={!!t.connectorKind && connectedKinds.has(t.connectorKind)} connecting={connecting === t.domain} onConnect={() => onConnect(t)} />
            ))}
          </Group>
          <Group title="dormant — still charging you?">
            {dormant.length === 0 ? <Empty>none</Empty> : dormant.map((t) => (
              <div key={t.domain} className="flex items-center gap-2 rounded-md border border-[color:var(--warning-border)] bg-warning-tint px-2.5 py-1.5">
                <Icon icon={AlertTriangle} size="xs" className="shrink-0 text-warning" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-sm text-foreground">{t.name}</span>
                <span className="shrink-0 text-[var(--text-size-label-xs)] text-warning">{Math.round(t.lastSeenDays / 30)}mo idle</span>
              </div>
            ))}
          </Group>
        </div>
      )}

      <div className="mt-6 flex justify-end">
        <Button onClick={onContinue}>Continue <Icon icon={ArrowRight} size="sm" className="ml-1" aria-hidden="true" /></Button>
      </div>
    </Card>
  )
}

function ToolRow({ tool, connected, connecting, onConnect }: { tool: SaasTool; connected: boolean; connecting: boolean; onConnect: () => void }) {
  return (
    <Card padding="none" className="flex items-center gap-2 px-2.5 py-1.5">
      <span className="min-w-0 flex-1 truncate text-sm text-foreground">{tool.name}</span>
      {connected ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-[var(--text-size-label-xs)] text-success"><Icon icon={Check} size="xs" aria-hidden="true" />connected</span>
      ) : tool.connectorKind ? (
        <Button size="sm" variant="ghost" disabled={connecting} onClick={onConnect} aria-label={`Connect ${tool.name}`}>
          <Icon icon={Link2} size="xs" className={cn('mr-1', connecting && 'animate-pulse')} aria-hidden="true" />{connecting ? 'Connecting…' : 'Connect'}
        </Button>
      ) : (
        <span className="shrink-0 text-[var(--text-size-label-xs)] text-muted-foreground">in use</span>
      )}
    </Card>
  )
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card padding="compact">
      <p className="mb-2 text-[var(--text-size-label-xs)] uppercase tracking-wide text-muted-foreground">{title}</p>
      <div className="space-y-1.5">{children}</div>
    </Card>
  )
}
function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}
