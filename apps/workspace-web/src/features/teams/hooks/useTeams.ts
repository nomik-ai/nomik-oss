import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { teamApi } from '../api/teamApi'
import type { TeamRole } from '@/shared/types/team'

export const useTeams = () =>
  useQuery({ queryKey: ['teams'], queryFn: teamApi.list })

export const useTeam = (id: string) =>
  useQuery({ queryKey: ['team', id], queryFn: () => teamApi.get(id), enabled: !!id })

export const useCreateTeam = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (data: { name: string; description?: string }) => teamApi.create(data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['teams'] }),
  })
}

export const useDeleteTeam = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => teamApi.remove(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['teams'] }),
  })
}

export const useInviteMember = (teamId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (data: { email: string; role: TeamRole }) => teamApi.addMember(teamId, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['team', teamId] }),
  })
}

export const useUpdateMemberRole = (teamId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (vars: { memberId: string; role: TeamRole }) =>
      teamApi.updateMemberRole(teamId, vars.memberId, vars.role),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['team', teamId] }),
  })
}

export const useRemoveMember = (teamId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (memberId: string) => teamApi.removeMember(teamId, memberId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['team', teamId] }),
  })
}
