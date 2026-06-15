export type TeamRole = 'owner' | 'admin' | 'member'
export type MemberStatus = 'active' | 'invited'

export interface Team {
  id: string
  name: string
  description?: string | null
  owner_id: string
  created_at: string
  updated_at: string
  member_count?: number
}

export interface TeamMember {
  id: string
  team_id: string
  user_id?: string | null
  email: string
  displayName?: string
  role: TeamRole
  status: MemberStatus
  created_at: string
}

export interface TeamDetail {
  team: Team
  members: TeamMember[]
  role: TeamRole
}
