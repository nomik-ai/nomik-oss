import { FileSearch } from 'lucide-react'
import { PageHeader } from '@nomik/ui'
import { ReviewLog } from '../components/ReviewLog'

// Data-access log — a routable Manage governance surface (was embedded in the
// Autonomy page with no URL of its own). Distinct from the Activity log: this is
// the record of what agents READ.
export function ReviewLogPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        icon={FileSearch}
        title="Data-access log"
        description="What your agents read, and when — the read-side audit trail across connectors and knowledge."
      />
      <ReviewLog />
    </div>
  )
}
