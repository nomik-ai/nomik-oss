// Context Genesis (B+C) — a group's DOSSIER: the engagement's inside, not a member list. Opens from a
// context card and reads GET /context/contexts/:id/dossier (built on the clamped projection): the model
// "where it stands + next move", the people as named roles, the open money + deadlines (incl. the
// invoice-PDF-sourced facts), and the named documents. A blob you can't read is homework — this is the read.
import { useQuery } from '@tanstack/react-query'
import { Banknote, CalendarClock, Users, FileText, ArrowRight, Boxes } from 'lucide-react'
import { Badge, Dialog, DialogContent, DialogHeader, DialogTitle, EmptyState, Icon, Skeleton, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { contextGenesisApi } from '../api/contextGenesisApi'

export function DossierDialog({ wsId, contextId, label, open, onOpenChange }: { wsId: string; contextId: string; label: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const q = useQuery({
    queryKey: ['ctx-genesis', 'dossier', wsId, contextId],
    queryFn: ({ signal }) => contextGenesisApi.dossier(wsId, contextId, signal),
    enabled: open && !!wsId && !!contextId,
  })
  const d = q.data
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Icon icon={Boxes} size="sm" className="text-signature" aria-hidden="true" /> {label}</DialogTitle>
        </DialogHeader>

        {q.isError ? (
          <StateBanner tone="error" title="Couldn't build the dossier" body={extractApiErrorMessage(q.error)} action={{ label: 'Retry', onClick: () => { void q.refetch() } }} />
        ) : q.isLoading || !d ? (
          <div className="space-y-2" aria-busy="true">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-6 rounded" />)}</div>
        ) : (
          <div className="space-y-4">
            <p className="font-mono text-code-xs text-muted-foreground">{d.headline}</p>

            {/* where it stands — the model narrative (only present once the threads were read closely) */}
            {d.whereItStands && <p className="text-sm leading-relaxed text-foreground">{d.whereItStands}</p>}

            {/* coverage — distinguish "nothing owed" from "not yet read closely" (no invented narrative) */}
            {!d.comprehended && (
              <p className="rounded-md border border-border bg-muted/40 p-2.5 text-label-xs text-muted-foreground">
                People here are known from your mail graph; these threads haven’t been read closely yet, so there’s no money / deadline / status read. A context sweep reads the active engagements.
              </p>
            )}

            {/* the draft-ready next move */}
            {d.nextMove && (
              <div className="rounded-md border border-brand/30 bg-brand/5 p-2.5">
                <p className="flex items-center gap-1.5 text-label-xs font-semibold uppercase tracking-wide text-brand-ink"><Icon icon={ArrowRight} size="xs" aria-hidden="true" /> next move</p>
                <p className="mt-1 text-sm text-foreground">{d.nextMove}</p>
              </div>
            )}

            {/* money / deadlines / documents — each document NAMED (filename · kind; a sensitive doc is "held") */}
            {(d.money.length > 0 || d.deadlines.length > 0 || d.documents.length > 0) && (
              <div className="flex flex-wrap gap-1.5">
                {d.money.map((m, i) => <Badge key={`m${i}`} variant="success" className="text-label-xs"><Icon icon={Banknote} size="xs" className="mr-1" />{m}</Badge>)}
                {d.deadlines.map((dl, i) => <Badge key={`d${i}`} variant="outline" className="text-label-xs"><Icon icon={CalendarClock} size="xs" className="mr-1" />{dl}</Badge>)}
                {d.documents.map((doc, i) => <Badge key={`doc${i}`} variant="outline" className="text-label-xs"><Icon icon={FileText} size="xs" className="mr-1" />{doc}</Badge>)}
              </div>
            )}

            {/* who is who */}
            {d.people.length > 0 && (
              <div>
                <p className="mb-1 flex items-center gap-1 text-label-xs uppercase tracking-wide text-muted-foreground"><Icon icon={Users} size="xs" aria-hidden="true" /> who is who</p>
                <ul className="space-y-0.5">
                  {d.people.map((p, i) => (
                    <li key={i} className="text-sm"><span className="font-medium text-foreground">{p.name}</span>{p.role && <span className="text-muted-foreground"> — {p.role}</span>}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* also involved — third parties named in the threads but not direct emailers */}
            {d.mentions.length > 0 && (
              <p className="text-label-xs text-muted-foreground"><span className="uppercase tracking-wide">also involved:</span> {d.mentions.join(' · ')}</p>
            )}

            {d.people.length === 0 && d.summaries.length === 0 && (
              <EmptyState icon={Boxes} title="Nothing to assemble yet" description="As this engagement's threads are comprehended, its dossier fills in here." />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
