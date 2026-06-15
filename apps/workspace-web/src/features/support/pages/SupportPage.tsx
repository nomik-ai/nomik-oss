import { toast } from 'sonner'
import { LifeBuoy } from 'lucide-react'
import { PageHeader } from '@nomik/ui'
import { useParams } from 'react-router'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { FeatureGate } from '@/features/suite/components/FeatureGate'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { RecordsSurface } from '@/features/records/components/RecordsSurface'
import { useDefineObjectType } from '@/features/records/hooks/useRecords'
import { ticketTypeDefinition } from '../lib/supportView'

// next-UX P6, SMB-SUITE-SPEC §5 (Support) — a curated suite module on the B1 records plane. The ticket
// list/detail/edit/timeline is the SHARED RecordsSurface bound to the `ticket` type; this module owns only
// its identity + the one-click "Enable Support" setup. See docs/specs/RECORDS-SUITE-UNIFICATION-SPEC.md.
export function SupportPage() {
  const { wsId = '' } = useParams()
  const enable = useDefineObjectType(wsId)
  const onEnable = () =>
    enable.mutate(ticketTypeDefinition(), {
      onSuccess: () => toast.success('Support enabled — add your first ticket'),
      onError: (err) => toast.error('Couldn’t enable Support', { description: extractApiErrorMessage(err) }),
    })

  return (
    <WorkspaceShell subpath="support">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader icon={LifeBuoy} title="Support" description="Tickets — subject, requester, status and priority, on the records plane." />
          <FeatureGate wsId={wsId} moduleId="support" name="Support">
            <div className="mt-6">
              <RecordsSurface
                wsId={wsId}
                objectType="ticket"
                setup={{
                  title: 'Enable Support',
                  description: 'Set up a tickets workspace — subject, requester, status, priority and assignee. One click; you can add fields later.',
                  cta: 'Enable Support',
                  onEnable,
                  isEnabling: enable.isPending,
                }}
              />
            </div>
          </FeatureGate>
        </div>
      </div>
    </WorkspaceShell>
  )
}
