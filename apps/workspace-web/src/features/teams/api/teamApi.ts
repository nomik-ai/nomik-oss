import { workspaceApiClient } from '@/shared/api/client'
import type { Team, TeamDetail, TeamMember, TeamRole } from '@/shared/types/team'

// Teams are served by workspaces-api (control plane) under /v1/teams.
export const teamApi = {
  list: async (): Promise<Team[]> => {
    const res = await workspaceApiClient.get('/v1/teams')
    return res.data.data.teams
  },

  get: async (id: string): Promise<TeamDetail> => {
    const res = await workspaceApiClient.get(`/v1/teams/${id}`)
    return res.data.data
  },

  create: async (data: { name: string; description?: string }): Promise<Team> => {
    const res = await workspaceApiClient.post('/v1/teams', data)
    return res.data.data.team
  },

  update: async (id: string, data: { name?: string; description?: string }): Promise<Team> => {
    const res = await workspaceApiClient.put(`/v1/teams/${id}`, data)
    return res.data.data.team
  },

  remove: async (id: string): Promise<void> => {
    await workspaceApiClient.delete(`/v1/teams/${id}`)
  },

  addMember: async (id: string, data: { email: string; role: TeamRole }): Promise<TeamMember> => {
    const res = await workspaceApiClient.post(`/v1/teams/${id}/members`, data)
    return res.data.data.member
  },

  updateMemberRole: async (id: string, memberId: string, role: TeamRole): Promise<TeamMember> => {
    const res = await workspaceApiClient.put(`/v1/teams/${id}/members/${memberId}`, { role })
    return res.data.data.member
  },

  removeMember: async (id: string, memberId: string): Promise<void> => {
    await workspaceApiClient.delete(`/v1/teams/${id}/members/${memberId}`)
  },
}
