import { Routes, Route } from 'react-router'
import { AgentsList } from './AgentsList'
import { AgentForm } from './AgentForm'
import { AgentBuildWizard } from './AgentBuildWizard'
import { AgentDetail } from './AgentDetail'

export function AgentsPage() {
  return (
    <Routes>
      <Route index element={<AgentsList />} />
      {/* next-UX P4 (gap 3.3) — create goes through the 5-step build wizard; edit keeps the
          single-page form (no wizard needed to tweak an existing agent). Both share useAgentForm. */}
      <Route path="create" element={<AgentBuildWizard />} />
      <Route path=":id" element={<AgentDetail />} />
      <Route path=":id/edit" element={<AgentForm />} />
    </Routes>
  )
}
