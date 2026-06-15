import { Routes, Route } from 'react-router'
import { TeamsListPage } from './TeamsListPage'
import { TeamDetailPage } from './TeamDetailPage'

export function TeamsPage() {
  return (
    <Routes>
      <Route index element={<TeamsListPage />} />
      <Route path=":id" element={<TeamDetailPage />} />
    </Routes>
  )
}
