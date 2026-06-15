// Org-wiki browse surface: a left-rail type tree (with live counts), a hybrid
// search box, and the result/browse cards. Search is the production-ready path
// (hybrid FTS+vector); the tree is the no-query browse path the list endpoint
// unlocks. Selecting a type filters BOTH browse and search.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { Badge, Button, EmptyState, ErrorState, Icon, LoadingState, PageHeader, SearchInput, Spinner, cn } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { Library, Plus, SearchX, Flag } from 'lucide-react'
import {
  useKnowledgeCounts,
  useKnowledgeList,
  useKnowledgeSearch,
  usePromotionQueue,
} from '../hooks/useKnowledge'
import type { KnowledgeType } from '../api/types'
import { TYPE_META, TYPE_ORDER } from '../lib/knowledgeMeta'
import { KnowledgeCard, type KnowledgeCardData } from './KnowledgeCard'

function LoadMoreSentinel({ onVisible, disabled }: { onVisible: () => void; disabled: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (disabled) return
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => { if (entries[0]?.isIntersecting) onVisible() },
      { rootMargin: '200px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [onVisible, disabled])
  return <div ref={ref} aria-hidden className="h-px w-full" />
}

function TreeRow({
  icon, label, count, badge, active, onClick,
}: {
  icon?: typeof Library
  label: string
  /** Numeric count shown at the end of the row. Always rendered when provided;
   *  zero is shown in muted ink so empty types remain distinguishable. */
  count?: number
  /** Optional badge slot — used for the Review/Promote row's pending count. */
  badge?: ReactNode
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors',
        active ? 'bg-signature-tint font-semibold text-signature' : 'text-foreground/80 hover:bg-accent',
      )}
    >
      {icon && <Icon icon={icon} size="sm" className="shrink-0" />}
      <span className="flex-1 truncate text-left">{label}</span>
      {badge}
      {typeof count === 'number' && (
        <span
          className={cn(
            'shrink-0 tabular-nums text-label-xs',
            count === 0 ? 'text-muted-foreground/40' : 'text-muted-foreground',
          )}
        >
          {count}
        </span>
      )}
    </button>
  )
}

// Sentinel value that signals the user has clicked the Review tree row.
const REVIEW_TYPE = '__review__' as const
type ActiveView = KnowledgeType | typeof REVIEW_TYPE | null

export function KnowledgeBrowser({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [activeView, setActiveView] = useState<ActiveView>(null)
  // Derive the knowledge type from the active view (null for All / Review).
  const activeType: KnowledgeType | null =
    activeView === null || activeView === REVIEW_TYPE ? null : activeView
  const searching = q.trim().length >= 2

  const counts = useKnowledgeCounts(workspaceId)
  const list = useKnowledgeList(workspaceId, { type: activeType ?? undefined })
  const search = useKnowledgeSearch(workspaceId, q, activeType ?? undefined)

  const pending = usePromotionQueue(workspaceId, 'pending')
  const pendingCount = pending.data?.length ?? 0

  const totalCount = useMemo(
    () => TYPE_ORDER.reduce((sum, t) => sum + (counts.data?.[t] ?? 0), 0),
    [counts.data],
  )

  // Navigate to the review page and keep the sidebar row highlighted.
  const handleReviewClick = useCallback(() => {
    setActiveView(REVIEW_TYPE)
    navigate(`/workspaces/${workspaceId}/knowledge/review`)
  }, [navigate, workspaceId])

  const openItem = useCallback(
    (id: string) => navigate(`/workspaces/${workspaceId}/knowledge/${id}`),
    [navigate, workspaceId],
  )
  const loadMore = useCallback(() => { void list.fetchNextPage() }, [list])

  const browseItems = useMemo(
    () => (list.data?.pages.flatMap((p) => p.items) ?? []) as KnowledgeCardData[],
    [list.data],
  )
  const searchCards: KnowledgeCardData[] = useMemo(
    () => (search.data?.hits ?? []).map((h) => ({
      id: h.item.id,
      type: h.item.type,
      scope: h.item.scope,
      agentId: h.item.agentId,
      title: h.item.title,
      snippet: h.item.body.slice(0, 280),
      tags: h.item.tags,
      createdAt: typeof h.item.createdAt === 'string' ? h.item.createdAt : new Date(h.item.createdAt).toISOString(),
      score: h.score,
      skillVersion: h.item.skillVersion,
      trust: h.item.trust,
      provenance: h.item.provenance,
      supersededBy: h.item.supersededBy,
    })),
    [search.data],
  )

  const activeMeta = activeType ? TYPE_META[activeType] : null

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Library}
        title="Knowledge"
        description="The org brain — standards, skills, and gotchas your agents read on every turn."
        actions={
          <Button size="sm" className="gap-1.5" onClick={() => navigate(`/workspaces/${workspaceId}/knowledge/new`)}>
            <Icon icon={Plus} />
            New article
          </Button>
        }
      />

      <SearchInput
        value={q}
        onValueChange={setQ}
        placeholder="Ask the org brain…"
        aria-label="Search knowledge"
      />

      <div className="grid grid-cols-1 gap-6 md:grid-cols-[200px_minmax(0,1fr)]">
        {/* Left type tree — matches wireframe frame 43: type counts always visible,
            Review/Promote row at the bottom with a pending badge. */}
        <aside className="space-y-0.5 md:sticky md:top-2 md:self-start">
          {/* ── Types section ── */}
          <p className="px-2.5 pb-0.5 pt-1 text-label-xs font-medium uppercase tracking-wider text-muted-foreground/60">
            Types
          </p>
          <TreeRow
            label="All"
            count={totalCount}
            active={activeView === null}
            onClick={() => setActiveView(null)}
          />
          {TYPE_ORDER.map((t) => (
            <TreeRow
              key={t}
              icon={TYPE_META[t].icon}
              label={TYPE_META[t].plural}
              // Always pass the count (undefined while loading → renders nothing;
              // once loaded, 0 renders in muted ink so empty types are distinct).
              count={counts.data !== undefined ? (counts.data[t] ?? 0) : undefined}
              active={activeView === t}
              onClick={() => setActiveView(t)}
            />
          ))}

          {/* ── Review section — wireframe §43 "Review" row with pending badge ── */}
          <p className="px-2.5 pb-0.5 pt-3 text-label-xs font-medium uppercase tracking-wider text-muted-foreground/60">
            Review
          </p>
          <TreeRow
            icon={Flag}
            label="Promote"
            badge={
              pendingCount > 0
                ? <Badge variant="warning" size="xs" aria-label={`${pendingCount} pending`}>{pendingCount}</Badge>
                : undefined
            }
            active={activeView === REVIEW_TYPE}
            onClick={handleReviewClick}
          />
        </aside>

        <main className="min-w-0">
          {searching ? (
            <SearchResults
              loading={search.isLoading || search.isFetching}
              error={search.error}
              onRetry={() => void search.refetch()}
              cards={searchCards}
              query={q}
              onOpen={openItem}
            />
          ) : (
            <BrowseList
              loading={list.isLoading}
              error={list.error}
              onRetry={() => void list.refetch()}
              items={browseItems}
              typeLabel={activeMeta?.plural ?? 'articles'}
              blurb={activeMeta?.blurb}
              hasNextPage={Boolean(list.hasNextPage)}
              fetchingNextPage={list.isFetchingNextPage}
              onLoadMore={loadMore}
              onOpen={openItem}
              onCreate={() => navigate(`/workspaces/${workspaceId}/knowledge/new`)}
            />
          )}
        </main>
      </div>
    </div>
  )
}

function CardGrid({ cards, onOpen }: { cards: KnowledgeCardData[]; onOpen: (id: string) => void }) {
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {cards.map((c) => <KnowledgeCard key={c.id} data={c} onOpen={onOpen} />)}
    </div>
  )
}

function SearchResults({
  loading, error, onRetry, cards, query, onOpen,
}: {
  loading: boolean
  error?: unknown
  onRetry?: () => void
  cards: KnowledgeCardData[]
  query: string
  onOpen: (id: string) => void
}) {
  if (loading) {
    return <LoadingState block label="Searching…" className="py-16" />
  }
  // A failed search must NOT masquerade as honest abstention — the empty state below
  // is the brain's "no authoritative match", which is a lie when the request errored.
  // (Only when we have no results to fall back on; a transient refetch keeps the list.)
  if (error && cards.length === 0) {
    return (
      <ErrorState
        title="Couldn’t search the brain"
        message={extractApiErrorMessage(error)}
        onRetry={onRetry}
        className="my-8"
      />
    )
  }
  if (cards.length === 0) {
    // Honest abstention — the engine returns nothing rather than its closest
    // (irrelevant) row. Never imply a match that isn't there.
    return (
      <EmptyState
        icon={SearchX}
        title="No authoritative match"
        description={`Nothing in the brain answers “${query.trim()}” yet. Try different words, or add an article so agents can cite it.`}
      />
    )
  }
  return (
    <div className="space-y-3">
      <p className="text-label-xs text-muted-foreground">
        {cards.length} result{cards.length === 1 ? '' : 's'} for “{query.trim()}”
      </p>
      <CardGrid cards={cards} onOpen={onOpen} />
    </div>
  )
}

function BrowseList({
  loading, error, onRetry, items, typeLabel, blurb, hasNextPage, fetchingNextPage, onLoadMore, onOpen, onCreate,
}: {
  loading: boolean
  error?: unknown
  onRetry?: () => void
  items: KnowledgeCardData[]
  typeLabel: string
  blurb?: string
  hasNextPage: boolean
  fetchingNextPage: boolean
  onLoadMore: () => void
  onOpen: (id: string) => void
  onCreate: () => void
}) {
  if (loading) {
    return <LoadingState block label="Loading…" className="py-16" />
  }
  // Don't render "No articles yet" when the fetch actually failed — that reads as an
  // authoritative "the org knows nothing" on the org-brain surface.
  if (error && items.length === 0) {
    return (
      <ErrorState
        title="Couldn’t load knowledge"
        message={extractApiErrorMessage(error)}
        onRetry={onRetry}
        className="my-8"
      />
    )
  }
  if (items.length === 0) {
    return (
      <EmptyState
        icon={Library}
        title={`No ${typeLabel.toLowerCase()} yet`}
        description={blurb ?? 'Author the first article so your agents have authoritative org-context to cite.'}
        action={<Button size="sm" className="gap-1.5" onClick={onCreate}><Icon icon={Plus} />New article</Button>}
      />
    )
  }
  return (
    <div className="space-y-3">
      {blurb && <p className="text-label-xs text-muted-foreground">{blurb}</p>}
      <CardGrid cards={items} onOpen={onOpen} />
      {hasNextPage && (
        <>
          <LoadMoreSentinel onVisible={onLoadMore} disabled={fetchingNextPage} />
          <div className="flex justify-center py-4 text-muted-foreground">
            {fetchingNextPage ? <Spinner size="sm" /> : (
              <Button variant="ghost" size="sm" onClick={onLoadMore}>Load more</Button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
