import { type ComponentType } from 'react'
import {
  MessagesSquare, Target, LayoutGrid, CalendarDays, Workflow, Library, DollarSign,
  FolderTree, ShieldCheck, SlidersHorizontal, Blocks, Sparkles,
} from 'lucide-react'
import { recallChatLocation } from '@/shared/lib/lastChatLocation'

// The SINGLE source of truth for the workspace's surfaces — consumed by the
// sidebar nav (`SurfaceList`) and the topbar breadcrumb (`WorkspaceBreadcrumb`).
// next-UX frame 02: surfaces live in the SIDEBAR, grouped; the topbar reads
// `Space › Surface`. Both the list and the breadcrumb derive their active state
// + label from this one registry so the two can never drift.

export type SurfaceKey =
  | 'chat' | 'voice' | 'goals' | 'board' | 'agenda' | 'workflows' | 'recipes' | 'knowledge' | 'cost' | 'fleet'
  | 'files' | 'terminal'
  | 'approvals' | 'grants' | 'manage'
  | 'suite'

export type SurfaceGroupId = 'work' | 'build' | 'governance' | 'suite'

// next-UX SHELL-AND-NAVIGATION.md — where a surface sits in the lean sidebar:
//   visible  = one of the ≤6 daily rows · more = collapsed under ⋯ More
//   needsYou = dynamic attention row (shown only when its count > 0)
//   pinned   = bottom utility (Suite · Manage)
export type SurfacePlacement = 'visible' | 'more' | 'needsYou' | 'pinned'

type IconType = ComponentType<{ className?: string }>

export interface SurfaceDef {
  key: SurfaceKey
  group: SurfaceGroupId
  /** Sidebar placement (lean nav). */
  placement: SurfacePlacement
  label: string
  icon: IconType
  /** Destination, built from the workspace-path helper (`ws('goals')`). Chat
   *  resumes the last channel, matching every surface's origin-aware back nav. */
  to: (ws: (p: string) => string, wsId: string) => string
  /** Same-origin chunk prefetch on hover/focus — specifiers MUST match the
   *  `lazy(() => import(...))` calls in App.tsx so Vite returns the same chunk. */
  prefetch: () => Promise<unknown>
  /** next-UX 03-scale frame 09 — progressive disclosure. Surfaces that are
   *  team/governance/monetization concepts the spec hides in a solo PRIVATE
   *  space ("approvals queue · only inline money gates", no team suite). Hidden
   *  when the active space is `kind:'personal'`; always shown in team/org spaces. */
  teamOnly?: boolean
  /** SHELL-AND-NAVIGATION.md v1.2 §2.E — optional L2 contextual-pane quick-links
   *  for a surface that has real sub-routes but no rich sub-nav of its own (Chat
   *  → channels and Manage → sections are derived directly by `ContextualPane`,
   *  NOT from here). The pane is a steady 3rd column: with `views` it lists them
   *  under the org/space switcher; with none it is just the switcher. Routes MUST
   *  exist in App.tsx — no fabricated links. */
  views?: ReadonlyArray<{ label: string; to: (ws: (p: string) => string) => string }>
}

// Group order + labels. A group with no label renders its rows without a header
// (used for Suite — a single marketplace entry that needs no section title).
export const SURFACE_GROUPS: ReadonlyArray<{ id: SurfaceGroupId; label?: string }> = [
  { id: 'work', label: 'Work' },
  { id: 'build', label: 'Build' },
  { id: 'governance', label: 'Governance' },
  { id: 'suite' },
]

export const SURFACES: readonly SurfaceDef[] = [
  // Work — the daily surfaces. (Voice folded into Chat: a call is a channel with
  // media. Fleet moved to Manage › People & agents — the daily lens is Goals,
  // not a roster — see SHELL-AND-NAVIGATION.md / nav-manifest.json.)
  { key: 'chat', group: 'work', placement: 'visible', label: 'Chat', icon: MessagesSquare, to: (ws, wsId) => recallChatLocation(wsId) ?? ws('c/global'), prefetch: () => import('@/features/agents/components/AgentMessagingLayout') },
  { key: 'goals', group: 'work', placement: 'visible', label: 'Goals', icon: Target, to: (ws) => ws('goals'), prefetch: () => import('@/features/goals/pages/GoalsHomePage') },
  { key: 'board', group: 'work', placement: 'visible', label: 'Board', icon: LayoutGrid, to: (ws) => ws('board'), prefetch: () => import('@/features/board/pages/BoardPage') },
  { key: 'agenda', group: 'work', placement: 'visible', label: 'Agenda', icon: CalendarDays, to: (ws) => ws('agenda'), prefetch: () => import('@/features/agenda/pages/AgendaSurfacePage') },
  // Knowledge's two peer views (Articles · Promotion queue) are IN-CONTENT tabs
  // (KnowledgeTabs), NOT an L2 pane — two tabs don't earn a 236px column (§2.E:
  // Knowledge has no sub-nav → pane collapses). No `views`.
  { key: 'knowledge', group: 'work', placement: 'visible', label: 'Knowledge', icon: Library, to: (ws) => ws('knowledge'), prefetch: () => import('@/features/knowledge/routes/KnowledgePage') },
  { key: 'cost', group: 'work', placement: 'visible', label: 'Cost', icon: DollarSign, to: (ws) => ws('cost'), prefetch: () => import('@/features/cost/pages/CostDashboardPage') },
  // ⋯ More — secondary daily surfaces, collapsed by default (pinnable later).
  { key: 'workflows', group: 'work', placement: 'more', label: 'Workflows', icon: Workflow, to: (ws) => ws('workflows'), prefetch: () => import('@/features/workflows/routes/WorkflowGalleryPage') },
  // Build — the agent's hands. (Terminal is a tab inside Files, not its own row.)
  { key: 'files', group: 'build', placement: 'more', label: 'Files', icon: FolderTree, to: (ws) => ws('files'), prefetch: () => import('@/features/workspace/components/WorkspaceIDE') },
  // Recipes — the curated agent-automation library (a full gallery surface, like
  // Workflows). nav-manifest.json §more lists it in the ⋯ More overflow (after
  // Workflows · Files); a 'work' surface that lives in More, not a daily row.
  // Promoting it from a breadcrumb-only alias to a real surface is what puts it
  // back in the sidebar More menu AND the ⌘K palette (both read this registry).
  { key: 'recipes', group: 'work', placement: 'more', label: 'Recipes', icon: Sparkles, to: (ws) => ws('recipes'), prefetch: () => import('@/features/recipes/routes/RecipesPage') },
  // Governance — Approvals is the dynamic "Needs you" queue (shown only when >0);
  // standing Grants live in Manage › Grants & mandates. Hidden in a solo private
  // space — there approvals happen inline as money gates (03-scale f09).
  { key: 'approvals', group: 'governance', placement: 'needsYou', label: 'Approvals', icon: ShieldCheck, teamOnly: true, to: (ws) => ws('approvals'), prefetch: () => import('@/features/agents/components/ApprovalsView') },
  // Pinned utilities — bottom of the sidebar.
  { key: 'suite', group: 'suite', placement: 'pinned', label: 'Suite', icon: Blocks, teamOnly: true, to: (ws) => ws('suite'), prefetch: () => import('@/features/suite/pages/SuiteMarketplacePage') },
  { key: 'manage', group: 'governance', placement: 'pinned', label: 'Manage', icon: SlidersHorizontal, to: (ws) => ws('manage'), prefetch: () => import('@/features/manage/ManageLayout') },
]

// Path matcher → { breadcrumb label, lit sidebar row }. A sidebar surface
// resolves by its own key (the URL segment === the SurfaceKey) straight off
// SURFACES — so only the segments that DON'T are spelled out here: chat's `c`
// route + its sibling views, the run sub-route, and Suite-only modules. (`lights`
// = the row that reads active; null = a real surface with no sidebar peer.)
// EXPORTED so `navCoverage.test.ts` can assert every workspace route in App.tsx
// resolves to a label here (no route may ship without a breadcrumb).
export const SEGMENT_ALIASES: Record<string, { label: string; lights: SurfaceKey | null }> = {
  c: { label: 'Chat', lights: 'chat' },
  events: { label: 'Activity', lights: 'chat' },
  threads: { label: 'Threads', lights: 'chat' },
  agents: { label: 'Agents', lights: 'chat' },
  me: { label: 'Profile', lights: 'chat' },
  'workflow-runs': { label: 'Workflows', lights: 'workflows' },
  crm: { label: 'CRM', lights: 'suite' },
  finance: { label: 'Finance', lights: 'suite' },
  support: { label: 'Support', lights: 'suite' },
  analytics: { label: 'Analytics', lights: 'suite' },
  records: { label: 'Records', lights: null },
  // (recipes is now a first-class `placement:'more'` surface — it resolves off
  // SURFACES by its own key, so it no longer needs a breadcrumb-only alias.)
  'external-agents': { label: 'External agents', lights: null },
  // Context Genesis (05b) — the dual-world onboarding flow. A real surface with
  // no sidebar peer (entered as a flow, not a permanent nav row), but it still
  // needs a breadcrumb so a user who lands here sees where they are.
  genesis: { label: 'Context setup', lights: null },
  // Retired sidebar surfaces — routes stay alive (deep-links / redirects) but
  // they're no longer standing rows; reached from their new home (Manage › Fleet,
  // Manage › Grants & mandates, Files-tab, Chat). Aliases keep the breadcrumb and
  // the nav-coverage gate green. See nav-manifest.json `retiredStandingRows`.
  voice: { label: 'Voice', lights: null },
  terminal: { label: 'Terminal', lights: 'files' },
  grants: { label: 'Grants', lights: null },
  fleet: { label: 'Fleet', lights: null },
}

function segmentMeta(pathname: string): { label: string; lights: SurfaceKey | null } | null {
  const seg = pathname.match(/\/workspaces\/[^/]+\/([^/?#]+)/)?.[1]
  if (!seg) return null
  if (seg in SEGMENT_ALIASES) return SEGMENT_ALIASES[seg]
  const surface = SURFACES.find((s) => s.key === seg)
  return surface ? { label: surface.label, lights: surface.key } : null
}

/** The sidebar surface to light for this path (null on the bare workspace root). */
export function activeSurfaceFromPath(pathname: string): SurfaceKey | null {
  return segmentMeta(pathname)?.lights ?? null
}

/** SHELL-AND-NAVIGATION.md v1.3 — does the active surface own a chrome L2 sub-nav?
 *  True for Manage (its sections) and any surface with `views` (quick-links).
 *  False for Chat (it owns its channel list in its OWN content) and flat surfaces
 *  (Goals/Board/Cost…), so the L2 pane collapses and content takes the width. */
export function hasContextualPane(pathname: string): boolean {
  const active = activeSurfaceFromPath(pathname)
  if (active === 'manage') return true
  const surface = SURFACES.find((s) => s.key === active)
  return Boolean(surface?.views && surface.views.length > 0)
}

/** Human label for the current surface — the trailing breadcrumb segment. */
export function surfaceLabelFromPath(pathname: string): string | null {
  return segmentMeta(pathname)?.label ?? null
}
