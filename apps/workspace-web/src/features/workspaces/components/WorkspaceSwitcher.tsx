import { useNavigate, useParams } from 'react-router'
import { Building2, ChevronDown, Hexagon, Lock, Plus, Settings } from 'lucide-react'
import {
  Icon,
  cn,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@nomik/ui'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'
import { useMyOrgs } from '@/features/organizations/hooks/useOrganizations'
import { groupWorkspacesByKind, levelOf, levelMeta, scopeWorkspacesToOrg, defaultWorkspaceForOrg, type LevelMeta } from '../lib/workspaceGroups'

// SHELL-AND-NAVIGATION.md §2.C — the TWO labelled switcher rows, so org/team
// switching is never ambiguous:
//   Row A — ⬢ <Org>  ORG  ⌄   → switch organization (+ a Manage <org> quick action)
//   Row B — 🏢 <Space> TEAM ⌄  → switch team / space WITHIN the current org
// One axis per control. The two are linked (v1.5): Row A scopes Row B. Picking an
// org switches you into one of its spaces (the active workspace's `orgId` IS the
// org context), and Row B then lists only that org's spaces + your personal ones —
// never the whole cross-org roster. Two layouts:
//   · 'stack'  (default) — the two rows stacked (used by the workspace picker).
//   · 'inline' (v1.3)    — two compact pills side by side, for the TOPBAR (the
//     switcher's home now that the L2 pane is conditional and Chat owns its own
//     channel sidebar). The chip is dropped inline; the icon carries the level.

// The lib stays React-free (icon-name strings); the component owns the mapping.
const LEVEL_ICON: Record<LevelMeta['icon'], typeof Lock> = { Hexagon, Building2, Lock }

function LevelChip({ text }: { text: string }) {
  return (
    <span className="ml-1.5 shrink-0 rounded border border-border px-1 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
      {text}
    </span>
  )
}

const ROW =
  'group flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-accent/60 ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
const PILL =
  'group flex h-8 max-w-[15ch] items-center gap-1.5 rounded-md px-2 text-left transition-colors hover:bg-accent ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

export function WorkspaceSwitcher({
  subpath,
  className,
  layout = 'stack',
}: {
  subpath: string
  className?: string
  layout?: 'stack' | 'inline'
}) {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const { data: workspaces } = useMyWorkspaces()
  const { data: orgs } = useMyOrgs()
  const cleanSub = subpath.replace(/^\/+/, '')
  const active = workspaces?.find((w) => w.id === wsId)

  if (!workspaces || workspaces.length === 0) return null

  const inline = layout === 'inline'
  const trig = inline ? PILL : ROW

  const switchSpace = (targetId: string): void => {
    if (!targetId || targetId === wsId) return
    navigate(`/workspaces/${targetId}/${cleanSub}`)
  }

  // Enter an org by switching INTO one of its spaces — the active workspace's
  // orgId IS the org context, so this re-scopes Row B to that org with no extra
  // state. Already in the org → no-op (the dot marks it). No space there yet →
  // open the org's page so you can attach/manage one.
  const selectOrg = (orgId: string): void => {
    if (orgId === currentOrg?.id) return
    const target = defaultWorkspaceForOrg(workspaces, orgId)
    if (target) switchSpace(target.id)
    else navigate(`/organizations/${orgId}`)
  }

  // ── Row A · ORGANIZATION ──────────────────────────────────────────────────
  // The org pill replaces the old OrgRail (v1.4), so it shows whenever you belong to
  // ANY org — even from a personal space with no org context — keeping org switching
  // reachable. Label falls back to "Organizations" when no current org is resolved.
  const currentOrg = orgs?.find((o) => o.id === active?.orgId) ?? (orgs?.length === 1 ? orgs[0] : undefined)
  const hasOrgs = (orgs?.length ?? 0) > 0
  const orgLabel = currentOrg?.name ?? 'Organizations'

  // ── Row B · SPACE ─────────────────────────────────────────────────────────
  const level = levelOf(active?.kind)
  const spaceChip = level === 'personal' ? 'PRIVATE' : level === 'org' ? 'ORG' : 'TEAM'
  const SpaceIcon = LEVEL_ICON[levelMeta(level).icon]
  const spaceName = active?.name ?? 'Workspace'

  return (
    <div className={cn('flex', inline ? 'items-center gap-1' : 'flex-col', className)}>
      {hasOrgs && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" data-testid="switcher-org" aria-label={currentOrg ? `Organization: ${currentOrg.name}` : 'Select organization'} title={inline ? orgLabel : undefined} className={trig}>
              <Icon icon={Hexagon} size="xs" className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{orgLabel}</span>
              {!inline && <LevelChip text="ORG" />}
              <Icon icon={ChevronDown} size="xs" className="shrink-0 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={6} className="min-w-60">
            <div className="px-2 py-1 text-label-xs uppercase tracking-wider text-muted-foreground">Switch organization</div>
            {(orgs ?? []).map((o) => (
              <DropdownMenuItem key={o.id} onSelect={() => selectOrg(o.id)} className="cursor-pointer">
                <Dot size="sm" className={cn('mr-2', o.id === currentOrg?.id ? 'bg-primary' : 'bg-muted-foreground/40')} />
                <span className="truncate">{o.name}</span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            {/* Quick action — open the CURRENT org's page (show/edit), distinct from switching above. */}
            {currentOrg && (
              <DropdownMenuItem onSelect={() => navigate(`/organizations/${currentOrg.id}`)} className="cursor-pointer">
                <Icon icon={Settings} size="sm" className="mr-2" /> Manage {currentOrg.name}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => navigate('/organizations')} className="cursor-pointer">
              <Icon icon={Plus} size="sm" className="mr-2" /> All organizations…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {inline && hasOrgs && <span className="select-none text-muted-foreground/50" aria-hidden="true">/</span>}

      {workspaces.length === 1 ? (
        // Nothing to switch to — a static identity row/pill.
        <div data-testid="switcher-space" title={inline ? spaceName : undefined} className={cn(inline ? 'flex h-8 max-w-[15ch] items-center gap-1.5 px-2' : 'flex w-full items-center gap-2 rounded-md px-2 py-1')}>
          <Icon icon={SpaceIcon} size="xs" className="shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{spaceName}</span>
          {!inline && <LevelChip text={spaceChip} />}
        </div>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" data-testid="switcher-space" aria-label={`Space: ${spaceName}`} title={inline ? spaceName : undefined} className={trig}>
              <Icon icon={SpaceIcon} size="xs" className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{spaceName}</span>
              {!inline && <LevelChip text={spaceChip} />}
              <Icon icon={ChevronDown} size="xs" className="shrink-0 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={6} className="w-[var(--radix-dropdown-menu-trigger-width)] min-w-60">
            <div className="px-2 py-1 text-label-xs uppercase tracking-wider text-muted-foreground">
              {currentOrg ? `Spaces in ${currentOrg.name}` : 'Switch team / space'}
            </div>
            {groupWorkspacesByKind(scopeWorkspacesToOrg(workspaces, currentOrg?.id)).map((group) => (
              <div key={group.level}>
                <div className="flex items-center gap-1.5 px-2 py-1 text-label-xs uppercase tracking-wider text-muted-foreground">
                  <Icon icon={LEVEL_ICON[group.icon]} size="xs" /> {group.label}
                </div>
                {group.items.map((w) => (
                  <DropdownMenuItem key={w.id} onSelect={() => switchSpace(w.id)} className="cursor-pointer">
                    <Dot size="sm" className={cn('mr-2', w.id === wsId ? 'bg-primary' : 'bg-muted-foreground/40')} />
                    <span className="truncate">{w.name}</span>
                  </DropdownMenuItem>
                ))}
              </div>
            ))}
            <DropdownMenuSeparator />
            {/* ?pick=1 — explicit intent; without it the picker auto-enters the last-used space. */}
            <DropdownMenuItem onSelect={() => navigate('/workspaces?pick=1')} className="cursor-pointer">
              <Icon icon={Building2} size="sm" className="mr-2" />
              All spaces…
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => navigate('/workspaces/new')} className="cursor-pointer">
              <Icon icon={Plus} size="sm" className="mr-2" />
              Create space…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
