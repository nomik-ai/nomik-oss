// D — "Who runs your life." The typed + model-enriched org domains the sweep discovered (your bank, lawyer,
// landlord, the SaaS that bills you, …) with the company's real identity and what it is TO you. Consumer
// inboxes are excluded server-side. RD2: the verdict is PROPOSED until the owner blesses it (Confirm) —
// which makes that domain the learned lexicon — or rejects it (Dismiss). Its own query, independent of the
// partition load.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Landmark, Globe2, ShieldCheck, Check, X } from 'lucide-react'
import { Badge, Button, Card, CardContent, Icon, Skeleton, StateBanner, cn } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { contextGenesisApi } from '../api/contextGenesisApi'

// Coarse type → a human label for the chip. Unknown/anything else falls through to the raw type.
const TYPE_LABEL: Record<string, string> = {
  bank: 'Bank', financial: 'Finance', legal: 'Legal', government: 'Government', utility: 'Utility',
  insurance: 'Insurance', healthcare: 'Healthcare', saas: 'SaaS', vendor: 'Vendor', retailer: 'Retailer',
  landlord: 'Property', education: 'Education', employer: 'Employer',
}

export function ProvidersPanel({ wsId }: { wsId: string }) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: ['ctx-genesis', 'providers', wsId],
    queryFn: ({ signal }) => contextGenesisApi.providers(wsId, signal),
    enabled: !!wsId,
  })
  const providers = q.data ?? []
  const invalidate = () => qc.invalidateQueries({ queryKey: ['ctx-genesis', 'providers', wsId] })

  const confirm = useMutation({
    mutationFn: (domain: string) => contextGenesisApi.confirmProvider(wsId, domain),
    onSuccess: () => { void invalidate(); toast.success('Provider confirmed') },
    onError: (e) => toast.error('Could not confirm', { description: extractApiErrorMessage(e) }),
  })
  const dismiss = useMutation({
    mutationFn: (domain: string) => contextGenesisApi.dismissProvider(wsId, domain),
    onSuccess: () => { void invalidate(); toast.success('Provider dismissed') },
    onError: (e) => toast.error('Could not dismiss', { description: extractApiErrorMessage(e) }),
  })
  const busyDomain = confirm.isPending ? confirm.variables : dismiss.isPending ? dismiss.variables : undefined

  if (q.isError) {
    return (
      <StateBanner
        tone="error"
        title="Couldn't load your providers"
        body={extractApiErrorMessage(q.error)}
        action={{ label: 'Retry', onClick: () => { void q.refetch() } }}
      />
    )
  }

  return (
    <section aria-labelledby="providers-heading">
      <div className="mb-3 flex items-center gap-2">
        <Icon icon={Landmark} size="sm" className="text-signature" />
        <h2 id="providers-heading" className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Who runs your life
        </h2>
      </div>

      {q.isLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 rounded-lg" />)}
        </div>
      ) : providers.length === 0 ? (
        <p className="text-label-xs text-muted-foreground">
          No providers identified yet — run Context setup to sweep your mailbox, and the organizations that
          run your life (bank, lawyer, landlord, the apps that bill you) surface here, named and explained.
        </p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {providers.map((p) => (
            <Card key={p.domain} className="border-t-2 border-t-signature">
              <CardContent className="p-3.5">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{p.name}</span>
                  {p.confirmed && (
                    <Icon icon={ShieldCheck} size="sm" className="shrink-0 text-success" aria-label="confirmed by you" />
                  )}
                </div>
                {p.functionInLife && (
                  <p className="mt-1 text-label-xs text-foreground/80">{p.functionInLife}</p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="text-label-xs">{TYPE_LABEL[p.type] ?? p.type}</Badge>
                  {p.industry && <Badge variant="outline" className="text-label-xs">{p.industry}</Badge>}
                  {p.country && (
                    <span className={cn('inline-flex items-center gap-1 text-label-xs text-muted-foreground')}>
                      <Icon icon={Globe2} size="xs" /> {p.country}
                    </span>
                  )}
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <p className="min-w-0 flex-1 truncate text-label-xs text-muted-foreground">{p.domain}</p>
                  {!p.confirmed && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="xs" variant="ghost" className="h-6 px-1.5"
                        disabled={busyDomain === p.domain}
                        onClick={() => confirm.mutate(p.domain)}
                        aria-label={`Confirm ${p.name}`}
                      >
                        <Icon icon={Check} size="xs" className="text-success" /> Confirm
                      </Button>
                      <Button
                        size="xs" variant="ghost" className="h-6 px-1.5"
                        disabled={busyDomain === p.domain}
                        onClick={() => dismiss.mutate(p.domain)}
                        aria-label={`Dismiss ${p.name}`}
                      >
                        <Icon icon={X} size="xs" />
                      </Button>
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </section>
  )
}
