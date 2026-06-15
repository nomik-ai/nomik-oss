import { Stamp } from 'lucide-react'
import { PageHeader } from '@nomik/ui'
import { MandateCenter } from '../components/MandateCenter'

// Grants & mandates — a routable Manage governance surface (was embedded in the
// Autonomy page with no URL of its own).
export function MandatesPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        icon={Stamp}
        title="Grants & mandates"
        description="Standing spend mandates your agents draw against, and the debit ledger of every payment they make."
      />
      <MandateCenter />
    </div>
  )
}
