// Reach matrix (09-governance f38) — "Connectors & Reach: who can touch what".
// A read-only governance surface that makes the isolation wall legible: every active
// binding × the five principal lenses (you · team agents · autonomous · other members
// · other org), plus the two fixed rule rows (money always-human, private memory
// you-only). Pure derivation (reachMatrix.ts) over the SAME bindings/catalog queries
// the Connectors page uses — shared cache, no extra fetch, no backend change.
import { useParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { ShieldCheck, Check, Minus, TriangleAlert, Lock, Building2, DollarSign, Brain } from 'lucide-react'
import {
  Badge, Icon, PageHeader, Skeleton, StateBanner, cn,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@nomik/ui'
import { connectionsApi } from '../api/connectionsApi'
import { buildReachMatrix, REACH_COLUMNS, type ReachCell, type ReachKind } from '../catalog/reachMatrix'

const KIND_TAG: Record<ReachKind, { icon: typeof Lock; cls: string }> = {
  personal: { icon: Lock, cls: 'border-primary/40 text-primary' },
  workspace: { icon: Building2, cls: 'border-border text-muted-foreground' },
  money: { icon: DollarSign, cls: 'border-warning/40 text-warning' },
  memory: { icon: Brain, cls: 'border-border text-muted-foreground' },
}

function Cell({ cell }: { cell: ReachCell }) {
  // Never colour-alone: an icon carries the verdict, a screen-reader word names it,
  // and the spec's short reason rides alongside.
  const meta =
    cell.verdict === 'yes'
      ? { icon: Check, cls: 'text-success', sr: 'Allowed' }
      : cell.verdict === 'gated'
        ? { icon: TriangleAlert, cls: 'text-warning', sr: 'Needs approval' }
        : { icon: Minus, cls: 'text-muted-foreground/40', sr: 'Blocked' }
  return (
    <span className="inline-flex items-center gap-1.5">
      <Icon icon={meta.icon} size="sm" className={cn('shrink-0', meta.cls)} aria-hidden />
      <span className="sr-only">{meta.sr}</span>
      {cell.note && <span className={cn('text-label-xs', cell.verdict === 'gated' ? 'text-warning' : 'text-muted-foreground/70')}>{cell.note}</span>}
    </span>
  )
}

export function ReachMatrixPage() {
  const { wsId = '' } = useParams()
  const catalog = useQuery({
    queryKey: ['connectors', wsId, 'catalog'],
    queryFn: () => connectionsApi.catalog(wsId),
    enabled: !!wsId,
  })
  const bindings = useQuery({
    queryKey: ['connectors', wsId, 'bindings'],
    queryFn: () => connectionsApi.listBindings(wsId),
    enabled: !!wsId,
  })

  const rows = buildReachMatrix(bindings.data ?? [], catalog.data ?? [])
  const isLoading = bindings.isLoading || catalog.isLoading

  return (
    <div>
      <PageHeader
        icon={ShieldCheck}
        title="Connectors & Reach"
        description="Who can touch what. A connector's reach is decided by its scope at connect time — personal binds to you, workspace is shared. Money and destructive actions always stop for a human."
      />

      {bindings.isError ? (
        <StateBanner
          tone="error"
          title="Couldn't load the reach matrix"
          body="The connector bindings request failed. Retry in a moment."
          action={{ label: 'Retry', onClick: () => { void bindings.refetch() } }}
          className="mt-6"
        />
      ) : isLoading ? (
        <Skeleton className="mt-6 h-64 w-full rounded-lg" />
      ) : (
        <div className="mt-6 overflow-x-auto rounded-lg border border-border">
          <Table resizable storageKey="colw:reach-matrix">
            <TableHeader>
              <TableRow>
                <TableHead className="min-w-[200px]">Connector / data</TableHead>
                {REACH_COLUMNS.map((c) => (
                  <TableHead key={c.key} className="whitespace-nowrap">
                    {c.label}
                    {c.sub && <span className="ml-1 text-label-xs font-normal text-muted-foreground">({c.sub})</span>}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const tag = KIND_TAG[row.kind]
                return (
                  <TableRow key={row.id}>
                    <TableCell className="py-2.5">
                      <span className="flex items-center gap-2">
                        <span className="font-medium">{row.label}</span>
                        <Badge variant="outline" className={cn('shrink-0 gap-1 text-label-xs', tag.cls)}>
                          <Icon icon={tag.icon} size="xs" /> {row.kindLabel}
                        </Badge>
                      </span>
                    </TableCell>
                    {REACH_COLUMNS.map((c) => (
                      <TableCell key={c.key} className="py-2.5"><Cell cell={row.cells[c.key]} /></TableCell>
                    ))}
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <p className="mt-3 text-label-xs text-muted-foreground">
        Read-only. Reach is enforced server-side by one policy point (ConnectionResolver); a personal
        connector is never reachable by an autonomous run, and another organization is blocked everywhere.
      </p>
    </div>
  )
}

export default ReachMatrixPage
