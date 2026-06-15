import { useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Contact, TrendingUp, type LucideIcon } from 'lucide-react'
import { Icon, PageHeader } from '@nomik/ui'
import { useParams } from 'react-router'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { FeatureGate } from '@/features/suite/components/FeatureGate'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { RecordsSurface } from '@/features/records/components/RecordsSurface'
import { useDefineObjectType } from '@/features/records/hooks/useRecords'
import { contactTypeDefinition } from '../lib/crmView'
import { PipelineSurface } from '../components/PipelineSurface'

// next-UX P6, frame 12 (CRM) — the first REAL suite module, built on the B1 records plane. Two tabs:
// Pipeline (deals, the generic records BoardView via PipelineSurface) and Contacts (the SHARED
// RecordsSurface bound to the `contact` type — saved views, layouts, inline edit, detail, provenance, all
// inherited). This module owns only its identity + the one-click "Enable CRM" setup. See
// docs/specs/RECORDS-SUITE-UNIFICATION-SPEC.md.
export function CrmPage() {
  const { wsId = '' } = useParams()
  const [tab, setTab] = useState<'pipeline' | 'contacts'>('pipeline')
  const enable = useDefineObjectType(wsId)
  const onEnable = () =>
    enable.mutate(contactTypeDefinition(), {
      onSuccess: () => toast.success('CRM enabled — add your first contact'),
      onError: (err) => toast.error('Couldn’t enable CRM', { description: extractApiErrorMessage(err) }),
    })

  return (
    <WorkspaceShell subpath="crm">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader icon={Contact} title="CRM" description="Your sales pipeline and customer list — deals by stage and contacts, on the records plane." />
          {/* The module's route honors the server-resolved state: renders the CRM surface only when CRM is
              ON; OSS-stripped / locked / soon get a gated card. */}
          <FeatureGate wsId={wsId} moduleId="crm" name="CRM">
            <div className="mt-6 flex items-center gap-1" role="tablist" aria-label="CRM views">
              <CrmTab active={tab === 'pipeline'} onClick={() => setTab('pipeline')} icon={TrendingUp}>Pipeline</CrmTab>
              <CrmTab active={tab === 'contacts'} onClick={() => setTab('contacts')} icon={Contact}>Contacts</CrmTab>
            </div>
            {tab === 'pipeline' ? (
              <PipelineSurface wsId={wsId} />
            ) : (
              <div className="mt-4">
                <RecordsSurface
                  wsId={wsId}
                  objectType="contact"
                  setup={{
                    title: 'Enable CRM',
                    description: 'Set up a contacts workspace — name, email, phone, tier and lifetime value. One click; you can add fields later.',
                    cta: 'Enable CRM',
                    onEnable,
                    isEnabling: enable.isPending,
                  }}
                />
              </div>
            )}
          </FeatureGate>
        </div>
      </div>
    </WorkspaceShell>
  )
}

function CrmTab({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: LucideIcon; children: ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={active} onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm transition-colors ${active ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'}`}>
      <Icon icon={icon} size="xs" /> {children}
    </button>
  )
}
