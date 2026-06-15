import { useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { Database, Pencil, Plus } from 'lucide-react'
import { Button, cn, EmptyState, Icon, Skeleton, StateBanner } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useMemberContext } from '@/features/member-context/hooks/useMemberContext'
import { useObjectTypes } from '../hooks/useRecords'
import { RecordsSurface } from '../components/RecordsSurface'
import { ObjectTypeBuilderDialog } from '../components/ObjectTypeBuilderDialog'
import type { ObjectTypeSummary } from '../api/types'

type BuilderState = { mode: 'create' | 'edit'; objectType?: string } | null

// next-UX records-plane B2 — the GENERIC records browser: a type picker over every registered object_type,
// rendering the shared RecordsSurface for the active one. The suite modules (CRM/Finance/Support) embed
// RecordsSurface directly bound to their type; this page is the type-agnostic entry at /records and
// /records/:objectType. See docs/specs/RECORDS-SUITE-UNIFICATION-SPEC.md.
//
// Layout (UX-SPEC §2.1 compact chrome): a data surface, not a document — full-bleed width, ONE slim page
// bar (identity + type tabs + type actions), then the surface's single toolbar row, then a grid that
// fills the remaining viewport. The topbar breadcrumb already names the surface, so no H1/PageHeader.
export function RecordsBrowserPage() {
  const { wsId = '', objectType } = useParams()
  return (
    <WorkspaceShell subpath="records">
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4 pt-3 sm:px-5">
        <RecordsLanding wsId={wsId} urlType={objectType} />
      </div>
    </WorkspaceShell>
  )
}

// Resolves WHICH object_type to show: the URL type when given, else the first registered type — so a bare
// /records lands on a real type instead of a hardcoded one that may not exist here. The tabs switch types.
function RecordsLanding({ wsId, urlType }: { wsId: string; urlType?: string }) {
  const navigate = useNavigate()
  const { data: types, isLoading, isError, refetch } = useObjectTypes(wsId)
  const me = useMemberContext()
  const isOwner = me.data?.profile.role === 'founder' // only the workspace owner may define/edit types (route is owner-gated)
  const [builder, setBuilder] = useState<BuilderState>(null)
  const builderDialog = builder && (
    <ObjectTypeBuilderDialog
      wsId={wsId} mode={builder.mode} objectType={builder.objectType}
      onClose={() => setBuilder(null)}
      onSaved={(key) => { setBuilder(null); navigate(`/workspaces/${wsId}/records/${key}`) }}
    />
  )

  if (isLoading) {
    return (
      <div className="mt-2 space-y-2" aria-busy="true" aria-label="Loading record types">
        {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} variant="block" className="h-11 w-full" />)}
      </div>
    )
  }
  if (isError || !types) {
    return (
      <StateBanner className="mt-2" tone="error" title="Couldn’t load record types"
        body="Something went wrong reaching this workspace’s records." action={{ label: 'Retry', onClick: () => { void refetch() } }} />
    )
  }
  if (types.length === 0) {
    return (
      <>
        <EmptyState className="mt-2" icon={Database} title="No record types yet"
          description="This workspace has no registered object types. Define one below, enable a module (e.g. CRM for contacts), or let an agent define one, to get started."
          action={isOwner ? <Button onClick={() => setBuilder({ mode: 'create' })}><Icon icon={Plus} size="xs" className="mr-1" /> New type</Button> : undefined} />
        {builderDialog}
      </>
    )
  }

  const activeType = urlType ?? types[0].key
  const active = types.find((t) => t.key === activeType)
  const canEditActive = isOwner && !!active && !active.system // system types are module-managed — don't offer to edit them
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2">
        <div className="flex items-center gap-2">
          <Icon icon={Database} size="sm" className="text-muted-foreground" />
          <h1 className="text-sm font-semibold">Records</h1>
        </div>
        <span className="h-5 w-px bg-border" aria-hidden="true" />
        <TypeTabs types={types} active={activeType} onSelect={(key) => navigate(`/workspaces/${wsId}/records/${key}`)} />
        {isOwner && (
          <div className="ml-auto flex items-center gap-2">
            {canEditActive && (
              <Button size="sm" variant="outline" className="h-8" onClick={() => setBuilder({ mode: 'edit', objectType: activeType })}>
                <Icon icon={Pencil} size="xs" className="mr-1" /> Edit fields
              </Button>
            )}
            <Button size="sm" className="h-8" onClick={() => setBuilder({ mode: 'create' })}>
              <Icon icon={Plus} size="xs" className="mr-1" /> New type
            </Button>
          </div>
        )}
      </div>
      <RecordsSurface wsId={wsId} objectType={activeType} fill />
      {builderDialog}
    </>
  )
}

// The registered types as pill tabs (label + count) — one click to switch, every type visible at a
// glance. Wraps when a workspace registers many types.
function TypeTabs({ types, active, onSelect }: { types: ObjectTypeSummary[]; active: string; onSelect: (key: string) => void }) {
  return (
    <nav className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Object type">
      {types.map((t) => {
        const isActive = t.key === active
        return (
          <button
            key={t.key} type="button" role="tab" aria-selected={isActive}
            onClick={() => onSelect(t.key)}
            className={cn(
              'rounded-full px-3 py-1 text-sm transition-colors',
              isActive ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
            )}
          >
            {t.label}
            {t.count ? <span className={cn('ml-1 text-code-xs', isActive ? 'opacity-70' : 'text-muted-foreground')}>{t.count}</span> : null}
          </button>
        )
      })}
    </nav>
  )
}
