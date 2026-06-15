import { Plug, Cpu, Users, Power, Bot, Settings, UsersRound, Phone, Gauge, ScrollText, CreditCard, Stamp, FileSearch, ShieldCheck, Boxes, Network, type LucideIcon } from 'lucide-react'
import { isCloud } from '@/lib/edition'

// The single source of truth for the Manage area's sections — consumed by both
// the sub-nav (ManageLayout) and the hub landing page (ManageHubPage). Adding a
// section here lights it up in both surfaces; wire its child route in App.tsx.
export interface ManageSection {
  to: string
  label: string
  icon: LucideIcon
  group: string
  desc: string
}

export const SECTIONS: ManageSection[] = [
  // People & agents — the workforce: roster, build, people, reach. (Fleet moved
  // here from a top-level surface; the daily lens on agents is Goals, not Fleet.)
  { to: 'manage/fleet', label: 'Fleet', icon: Network, group: 'People & agents', desc: 'The roster of agents and people in this space.' },
  { to: 'manage/agents', label: 'Agents', icon: Bot, group: 'People & agents', desc: 'Build, configure, and run your agent fleet.' },
  { to: 'manage/members', label: 'Members', icon: Users, group: 'People & agents', desc: 'People, roles, and invitations.' },
  { to: 'manage/teams', label: 'Teams', icon: UsersRound, group: 'People & agents', desc: 'Group members into teams.' },
  { to: 'manage/reach', label: 'Reach', icon: ShieldCheck, group: 'People & agents', desc: 'Who can touch each connector — the isolation wall, made legible.' },
  // Workspace — the tools and config the space runs on.
  { to: 'manage/connectors', label: 'Connectors', icon: Plug, group: 'Workspace', desc: 'Tools and accounts your agents act through.' },
  { to: 'manage/providers', label: 'AI Providers', icon: Cpu, group: 'Workspace', desc: 'Model providers and API keys.' },
  { to: 'manage/voice', label: 'Voice', icon: Phone, group: 'Workspace', desc: 'Phone numbers and call rooms.' },
  { to: 'manage/settings', label: 'Settings', icon: Settings, group: 'Workspace', desc: 'Workspace name, visibility, and the danger zone.' },
  // Governance — how far agents may act + the audit trail.
  { to: 'manage/autonomy', label: 'Autonomy', icon: Gauge, group: 'Governance', desc: 'How far agents can act on their own, per class of action.' },
  { to: 'manage/mandates', label: 'Grants & mandates', icon: Stamp, group: 'Governance', desc: 'Standing spend mandates and the debit ledger.' },
  { to: 'manage/context', label: 'Context', icon: Boxes, group: 'Governance', desc: 'Your worlds — keep, merge or split what the sweep discovered.' },
  { to: 'manage/review-log', label: 'Data-access log', icon: FileSearch, group: 'Governance', desc: 'What agents read, and when.' },
  { to: 'manage/activity', label: 'Activity log', icon: ScrollText, group: 'Governance', desc: 'Every governed action, audited.' },
  { to: 'manage/killswitch', label: 'Kill-switch', icon: Power, group: 'Governance', desc: 'Halt all agent action instantly.' },
  // Billing — cloud-edition (ee/) surface, hidden in OSS builds.
  ...(isCloud() ? [{ to: 'manage/billing', label: 'Billing', icon: CreditCard, group: 'Billing', desc: 'Plan, seats, and invoices.' } as ManageSection] : []),
]

// Unique groups in declaration order — drives the section headers without any
// render-time mutation (react-compiler safe).
export const GROUPS = [...new Set(SECTIONS.map((s) => s.group))]
