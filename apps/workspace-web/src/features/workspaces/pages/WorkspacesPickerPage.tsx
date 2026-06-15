import { useMemo, useState, type ReactNode } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router'
import { ChevronRight, LogOut, Plus, UserCog } from 'lucide-react'
import {
  Button,
  Card,
  EmptyState,
  Icon,
  LoadingState,
  Tag,
  NomikWordmarkArtwork,
  SearchInput,
  cn,
} from '@nomik/ui'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'
import type { WorkspaceSummary } from '@/features/member-context/api/memberContextApi'
import { useActiveWorkspaceId, setActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { OrgTippingPointPrompt } from '@/features/organizations/components/OrgTippingPointPrompt'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { agentColor, initials } from '@/shared/lib/identity'
import { timeAgo } from '@/shared/lib/time'

// The app's front door. Showing a picker to someone with one workspace (or a
// known last-used one) is a dead stop, so this page AUTO-ENTERS whenever the
// destination is unambiguous and only paints the chooser when a real choice
// exists. `?pick=1` is the explicit-intent escape (WorkspaceSwitcher's "All
// workspaces…", crash-recovery links) — without it, recovery from a broken
// workspace route would bounce straight back into the broken route.
//
// Workspace creation is in-app (the onboarding wizard); the picker consumes
// existing workspaces and offers a first-run create when there are none.

// Only show the filter once the list outgrows a single glance.
const SEARCH_THRESHOLD = 8

function PickerShell({ children }: { children: ReactNode }) {
  return (
    // Anchored to the upper third (not dead-center): the list grows downward
    // without re-centering, so adding/filtering workspaces never shifts the
    // heading the eye is parked on.
    <div className="min-h-screen bg-background flex flex-col items-center px-4 py-10 sm:pt-[14vh] sm:pb-16">
      <div className="w-full max-w-md flex flex-col gap-7">
        <NomikWordmarkArtwork size={24} className="self-start" />
        {children}
      </div>
    </div>
  )
}

function WorkspaceRow({
  workspace,
  isLast,
  index,
  onEnter,
}: {
  workspace: WorkspaceSummary
  isLast: boolean
  index: number
  onEnter: (id: string) => void
}) {
  const tile = agentColor(workspace.id)
  const meta = workspace.description?.trim()
    || (workspace.lastAccessedAt ? `Active ${timeAgo(workspace.lastAccessedAt)}` : null)
  return (
    <li
      className="motion-safe:animate-rise-in"
      style={{ animationDelay: `${Math.min(index, 12) * 30}ms` }}
    >
      <button
        type="button"
        onClick={() => onEnter(workspace.id)}
        className={cn(
          'group flex w-full items-center gap-3 px-4 py-3 text-left transition-colors',
          'hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
        )}
      >
        {/* Same identity language as WorkspaceSwitcher: colored initial tile
            derived from the workspace id, deep-teal ink for both-mode contrast. */}
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-sm font-semibold text-primary-foreground"
          style={{ background: tile.bg }}
          aria-hidden="true"
        >
          {initials(workspace.name)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-foreground">{workspace.name}</span>
          {meta && <span className="block truncate text-xs text-muted-foreground">{meta}</span>}
        </span>
        {isLast && (
          <Tag tone="signature" className="shrink-0">
            Last used
          </Tag>
        )}
        <Icon
          icon={ChevronRight}
          size="sm"
          className="shrink-0 text-muted-foreground opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none"
        />
      </button>
    </li>
  )
}

export function WorkspacesPickerPage() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const lastUsed = useActiveWorkspaceId()
  const email = useAuthStore((s) => s.user?.email)
  const { data: workspaces, isLoading, isError, refetch } = useMyWorkspaces()
  const [query, setQuery] = useState('')

  const signOut = async () => {
    await useAuthStore.getState().logout()
    window.location.href = '/login'
  }

  // Explicit intent — the operator asked for the chooser; never auto-enter.
  const explicitPick = params.get('pick') === '1'

  // Last-used first, then most recently touched, then name. Memoized off the
  // raw list so typing in the filter doesn't re-sort.
  const sorted = useMemo(() => {
    if (!workspaces) return []
    return [...workspaces].sort((a, b) => {
      if (a.id === lastUsed) return -1
      if (b.id === lastUsed) return 1
      const at = a.lastAccessedAt ? Date.parse(a.lastAccessedAt) : 0
      const bt = b.lastAccessedAt ? Date.parse(b.lastAccessedAt) : 0
      if (at !== bt) return bt - at
      return a.name.localeCompare(b.name)
    })
  }, [workspaces, lastUsed])

  const enter = (id: string) => {
    setActiveWorkspaceId(id)
    navigate(`/workspaces/${id}/c/global`)
  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <LoadingState label="Loading workspaces…" block />
      </div>
    )
  }

  if (isError) {
    return (
      <PickerShell>
        <div className="space-y-3">
          <h1 className="font-display text-xl font-extrabold tracking-tight">Couldn’t load your workspaces</h1>
          <p className="text-sm text-muted-foreground">Check your connection, then try again.</p>
          <Button variant="outline" size="sm" onClick={() => void refetch()}>Try again</Button>
        </div>
      </PickerShell>
    )
  }

  // Unambiguous destination → skip the chooser entirely. A stale last-used id
  // (workspace deleted / access revoked since the last visit) won't match the
  // fresh list, so it can never redirect into a 403 loop — it just falls
  // through to the chooser. WorkspaceLayout mirrors :wsId into localStorage.
  if (!explicitPick && sorted.length > 0) {
    const target = sorted.find((w) => w.id === lastUsed) ?? (sorted.length === 1 ? sorted[0] : null)
    if (target) return <Navigate to={`/workspaces/${target.id}/c/global`} replace />
  }

  if (sorted.length === 0) {
    return (
      <PickerShell>
        <div className="space-y-2">
          <h1 className="font-display text-2xl font-extrabold tracking-tight">Welcome to Nomik</h1>
          <p className="text-sm text-muted-foreground">
            Your AI back office starts with a workspace — it takes a minute to set up.
          </p>
        </div>
        <div className="space-y-4">
          <Button variant="default" className="w-full" onClick={() => navigate('/onboarding')}>
            <Icon icon={Plus} />
            Create your first workspace
          </Button>
          <button
            type="button"
            onClick={signOut}
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <Icon icon={LogOut} size="sm" />
            Sign out
          </button>
        </div>
      </PickerShell>
    )
  }

  const q = query.trim().toLowerCase()
  const visible = q
    ? sorted.filter((w) => w.name.toLowerCase().includes(q) || w.description?.toLowerCase().includes(q))
    : sorted

  return (
    <PickerShell>
      <div className="space-y-1">
        <h1 className="font-display text-2xl font-extrabold tracking-tight">Open a workspace</h1>
        <p className="text-sm text-muted-foreground">Pick up where you left off, or jump somewhere new.</p>
      </div>

      {/* next-UX P5 (frame 11) — the lazy-org tipping-point offer; renders only when earned. */}
      <OrgTippingPointPrompt />

      {sorted.length >= SEARCH_THRESHOLD && (
        <SearchInput
          value={query}
          onValueChange={setQuery}
          placeholder="Filter workspaces…"
          aria-label="Filter workspaces"
        />
      )}

      <Card padding="none" className="overflow-hidden">
        {visible.length === 0 ? (
          <div aria-live="polite">
            <EmptyState variant="bare" title={`No workspaces match “${query.trim()}”.`} />
          </div>
        ) : (
          <ul className="divide-y divide-border/60">
            {visible.map((w, i) => (
              <WorkspaceRow key={w.id} workspace={w} isLast={w.id === lastUsed} index={i} onEnter={enter} />
            ))}
          </ul>
        )}
      </Card>

      <div className="flex items-center justify-between">
        <Button variant="ghost" size="sm" onClick={() => navigate('/workspaces/new')}>
          <Icon icon={Plus} size="sm" />
          New workspace
        </Button>
        <button
          type="button"
          onClick={() => navigate('/account')}
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <Icon icon={UserCog} size="sm" />
          Account
        </button>
      </div>

      {/* Who am I + the way out — the front door must always show both. */}
      {email && (
        <p className="border-t border-border/60 pt-4 text-xs text-muted-foreground">
          Signed in as <span className="font-medium text-foreground/80">{email}</span>
          <span aria-hidden="true"> · </span>
          <button type="button" onClick={signOut} className="underline underline-offset-2 hover:text-foreground">
            Sign out
          </button>
        </p>
      )}
    </PickerShell>
  )
}
