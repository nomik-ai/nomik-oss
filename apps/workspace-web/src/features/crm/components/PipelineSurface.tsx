import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Plus, Sparkles, TrendingUp } from 'lucide-react'
import { Button, Card, CardContent, EmptyState, Icon, Input, SimpleSelect, Skeleton, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useFormatters } from '@/shared/intl'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { BoardView } from '@/features/records/components/BoardView'
import { RecordDetailDrawer } from '@/features/records/components/RecordDetailDrawer'
import { recordsApi } from '@/features/records/api/recordsApi'
import { flattenPages } from '@/features/records/lib/viewConfig'
import { useObjectType, useRecordsList, useUpdateRecord, useCreateRecord, useRecordProvenance } from '@/features/records/hooks/useRecords'
import { dealTypeDefinition, pipelineValueUsd, DEAL_STAGES } from '../lib/dealView'

// CRM pipeline (SMB-SUITE-SPEC §4 "board (deals)") — the sales pipeline as a records-plane kanban: deals
// grouped by the promoted `stage` single_select, drag/keyboard to advance a deal, add inline, open the
// full record drawer (detail + activity) on click. Pure consumer of the B1 records plane + the generic
// BoardView — no bespoke board code. Self-provisions the `deal` type on a workspace that predates install.
const cap = (s: string) => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)

export function PipelineSurface({ wsId }: { wsId: string }) {
  const fmt = useFormatters()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { data: type, isLoading, isError, refetch } = useObjectType(wsId, 'deal')
  const ready = !!type
  // All hooks run unconditionally (gated by `ready`) so the render branches below don't trip hooks rules.
  const list = useRecordsList(wsId, 'deal', ready, { field: 'amount', dir: 'desc' }, [])
  const rows = flattenPages(list.data?.pages)
  const provenance = useRecordProvenance(wsId, 'deal', rows.map((r) => r.id)).data
  const { mutate: updateRecord } = useUpdateRecord(wsId, 'deal')
  const [adding, setAdding] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)

  const enable = useMutation({
    mutationFn: () => recordsApi.defineObjectType(wsId, dealTypeDefinition()),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['records-type', wsId, 'deal'] }); toast.success('Pipeline ready — add your first deal') },
    onError: (err) => toast.error('Couldn’t set up the pipeline', { description: extractApiErrorMessage(err) }),
  })

  const onMove = (rowId: string, value: string | null) =>
    updateRecord({ id: rowId, field: 'stage', value: value ?? undefined }, {
      onError: (err) => toast.error('Couldn’t move the deal', { description: extractApiErrorMessage(err) }),
    })

  if (isLoading) {
    return (
      <div className="mt-8 flex gap-3" aria-busy="true" aria-label="Loading pipeline">
        {[0, 1, 2, 3].map((i) => <Skeleton key={i} variant="block" className="h-64 w-64" />)}
      </div>
    )
  }
  if (isError) {
    return (
      <StateBanner className="mt-8" tone="error" title="Couldn’t load the pipeline"
        body="Something went wrong reaching your deals." action={{ label: 'Retry', onClick: () => { void refetch() } }} />
    )
  }
  if (!type) {
    return (
      <EmptyState className="mt-8" icon={Sparkles} title="Set up your pipeline"
        description="Create a deal pipeline — title, stage, amount and close date. One click; agents and you fill it from here."
        action={
          <Button onClick={() => enable.mutate()} disabled={enable.isPending}>
            <Icon icon={Sparkles} size="xs" className="mr-1" /> {enable.isPending ? 'Setting up…' : 'Set up pipeline'}
          </Button>
        } />
    )
  }

  const stageField = type.fields.find((f) => f.key === 'stage')
  const stages = (stageField?.options as string[] | undefined) ?? [...DEAL_STAGES]
  const totalUsd = pipelineValueUsd(rows)

  return (
    <>
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Icon icon={TrendingUp} size="xs" />
          <span><span className="font-semibold text-foreground tabular-nums">{fmt.number(totalUsd, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })}</span> in pipeline · {rows.length} deal{rows.length === 1 ? '' : 's'}</span>
        </div>
        <Button size="sm" variant={adding ? 'outline' : 'default'} onClick={() => setAdding((v) => !v)}>
          <Icon icon={Plus} size="xs" className="mr-1" /> {adding ? 'Close' : 'New deal'}
        </Button>
      </div>

      {adding && <AddDealForm wsId={wsId} stages={stages} onDone={() => setAdding(false)} />}

      {rows.length === 0 && !list.isLoading ? (
        <Card className="mt-3"><CardContent className="p-0">
          <EmptyState variant="bare" icon={TrendingUp} title="No deals yet" description="Add your first deal with the button above, or let an agent open one." />
        </CardContent></Card>
      ) : (
        <div className={`mt-3 ${scopePendingClass(list.isPlaceholderData)}`} aria-busy={list.isPlaceholderData}>
          <BoardView rows={rows} fields={type.fields} onMove={onMove} onOpen={setOpenId} provenance={provenance} />
        </div>
      )}

      {list.hasNextPage && (
        <div className="mt-3 flex justify-center">
          <Button variant="outline" size="sm" onClick={() => list.fetchNextPage()} disabled={list.isFetchingNextPage}>
            {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}

      {openId && (
        <RecordDetailDrawer
          wsId={wsId} type={type} recordId={openId} onClose={() => setOpenId(null)}
          // Full page lives on the records browser — one full-view mechanism for the whole app.
          onExpand={() => navigate(`/workspaces/${wsId}/records/deal?r=${openId}&rv=full`)}
        />
      )}
    </>
  )
}

function AddDealForm({ wsId, stages, onDone }: { wsId: string; stages: string[]; onDone: () => void }) {
  const create = useCreateRecord(wsId, 'deal')
  const [title, setTitle] = useState('')
  const [stage, setStage] = useState(stages[0] ?? 'lead')
  const [amount, setAmount] = useState('')

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const t = title.trim()
    if (!t) return
    const fields: Record<string, unknown> = { title: t, stage }
    const usdNum = Number(amount)
    if (amount.trim() && Number.isFinite(usdNum)) fields.amount = Math.round(usdNum * 100) // currency = minor units
    create.mutate(fields, {
      onSuccess: () => { onDone(); setTitle(''); setAmount(''); toast.success(`Added “${t}”`) },
      onError: (err) => toast.error('Couldn’t add the deal', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <form onSubmit={submit} className="mt-3 rounded-lg border border-border bg-card/40 p-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Input aria-label="Deal title" placeholder="Deal title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} autoFocus />
        <SimpleSelect aria-label="Stage" value={stage} onValueChange={setStage}
          options={stages.map((s) => ({ value: s, label: cap(s) }))} />
        <Input aria-label="Amount (USD)" placeholder="Amount (USD)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </div>
      <Button type="submit" disabled={!title.trim() || create.isPending} className="mt-2 w-full sm:w-auto">
        {create.isPending ? 'Adding…' : 'Add deal'}
      </Button>
    </form>
  )
}
