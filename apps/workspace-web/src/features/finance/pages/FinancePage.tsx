import { useState } from 'react'
import { Receipt, Wallet, Check, X, Plus, Building2 } from 'lucide-react'
import { Button, Card, CardContent, Icon, PageHeader } from '@nomik/ui'
import { useNavigate, useParams } from 'react-router'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { FeatureGate } from '@/features/suite/components/FeatureGate'
import { RecordsSurface } from '@/features/records/components/RecordsSurface'
import { InvoiceComposer } from '../components/InvoiceComposer'
import { CompanyProfileDialog } from '../components/CompanyProfileDialog'
import { ArAgingDashboard } from '../components/ArAgingDashboard'
import { useAgents } from '@/features/agents/hooks/useAgentMessaging'
import { useAgentIdentity } from '@/features/agents/hooks/useAgentIdentity'
import { useUnifiedApprovals, useResolveAnyApproval } from '@/features/agents/hooks/useApprovals'
import { timeAgo } from '@/shared/lib/time'

// SMB-SUITE-SPEC §5 (Finance) + INVOICING-ENGINE-SPEC P1 — invoices are MANAGED records owned by the
// invoicing engine. The list/detail is the SHARED RecordsSurface bound to the read-only `invoice` type;
// the Invoice Composer is the WRITE door (engine API). The managed type is provisioned on the first
// create — so the "enable" empty state just opens the composer ("create your first invoice").
export function FinancePage() {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const [composer, setComposer] = useState<null | 'invoice' | 'estimate'>(null)
  const [profileOpen, setProfileOpen] = useState(false)

  return (
    <WorkspaceShell subpath="finance">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader icon={Receipt} title="Finance" description="Invoices — composed, numbered (gapless), and finalized on the records plane." />
          <FeatureGate wsId={wsId} moduleId="finance" name="Finance">
            <FinanceApprovals />
            <ArAgingDashboard wsId={wsId} />
            <div className="mt-6 mb-3 flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={() => setProfileOpen(true)}><Icon icon={Building2} size="xs" className="mr-1" /> Company profile</Button>
              <Button size="sm" variant="outline" onClick={() => setComposer('estimate')}><Icon icon={Plus} size="xs" className="mr-1" /> New estimate</Button>
              <Button size="sm" onClick={() => setComposer('invoice')}><Icon icon={Plus} size="xs" className="mr-1" /> New invoice</Button>
            </div>
            <RecordsSurface
              wsId={wsId}
              objectType="invoice"
              onOpenRecord={(id) => navigate(`/workspaces/${wsId}/finance/invoices/${id}`)}
              setup={{
                title: 'Create your first invoice',
                description: 'Compose an invoice — customer, line items, tax and terms. It gets a gapless number when you finalize.',
                cta: 'New invoice',
                onEnable: () => setComposer('invoice'),
                isEnabling: false,
              }}
            />
            <InvoiceComposer wsId={wsId} open={composer !== null} mode={composer ?? 'invoice'} onClose={() => setComposer(null)} />
            <CompanyProfileDialog wsId={wsId} open={profileOpen} onClose={() => setProfileOpen(false)} />
          </FeatureGate>
        </div>
      </div>
    </WorkspaceShell>
  )
}

// "governance IS a finance product": REAL pending MONEY approvals surface here with inline Approve/Hold,
// reusing the unified approvals ledger (approving executes the held action server-side, D-AG-5). Hidden
// when nothing is staged. Money tone (signature) per the design system's consequential-spend signal.
function FinanceApprovals() {
  const { approvals } = useUnifiedApprovals()
  const { resolve, resolvingId } = useResolveAnyApproval()
  const { data: agents = [] } = useAgents()
  const { labelOf } = useAgentIdentity(agents)
  const money = approvals.filter((a) => a.riskCategory === 'money' && a.status === 'pending')
  if (money.length === 0) return null
  const titleOf = (a: (typeof money)[number]) => a.action?.summary || a.evidence?.summary || a.id
  return (
    <Card className="mt-6 border-signature/40">
      <CardContent className="p-0">
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
          <Icon icon={Wallet} size="sm" className="text-signature" />
          <span className="text-sm font-semibold">Money — needs your approval</span>
          <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-signature/15 px-1.5 text-label-xs font-semibold text-signature">{money.length}</span>
          <span className="text-code-xs text-muted-foreground">spend &amp; payouts an agent has staged — nothing moves until you approve</span>
        </div>
        {money.map((a) => {
          const busy = resolvingId === a.id
          return (
            <div key={a.id} className="flex items-start gap-3 border-b border-border px-4 py-3 last:border-0">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{titleOf(a)}</p>
                <p className="text-code-xs text-muted-foreground">
                  @{labelOf(a.requesterId)} · {timeAgo(a.createdAt)}{a.expiresAt ? ` · expires ${timeAgo(a.expiresAt)}` : ''}
                </p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button size="sm" className="h-7 px-2" disabled={busy} onClick={() => resolve(a, 'approve')}>
                  <Icon icon={Check} size="xs" className="mr-1" /> Approve
                </Button>
                <Button size="sm" variant="outline" className="h-7 px-2" disabled={busy} onClick={() => resolve(a, 'deny')}>
                  <Icon icon={X} size="xs" className="mr-1" /> Hold
                </Button>
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}
