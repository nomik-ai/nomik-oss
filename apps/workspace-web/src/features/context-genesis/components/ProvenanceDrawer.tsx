import { useMemo } from 'react'
import { Card, cn, Icon, Sheet, Spinner } from '@nomik/ui'
import { X } from 'lucide-react'
import { useContextProject } from '../hooks/useContextProject'
import { buildLabelMap, buildProfile, indexContexts } from '../lib/projectionView'
import { trustStyle, SENSITIVITY_STYLE, WORLD_STYLE } from '../lib/worldStyle'
import type { ContextRow } from '../lib/types'

// Context Genesis (B2 · G6) — open any node: items, facts, and "why did it know?". Re-reads the FROZEN
// project() lens focused on this record (topic=recordId, depth=facts) — the deepest, costliest tier,
// spent only where you look. Every claim carries its trust (DKIM, not the From header — F2) and
// confidence; map-not-copy means the source is re-fetched, never warehoused. Rendered in the canonical
// <Sheet mode="modal"> drawer — it owns the scrim, role=dialog, Esc, and focus management.

interface ProvenanceDrawerProps {
  wsId: string
  recordId: string
  label: string
  contexts: ContextRow[]
  onClose: () => void
}

export function ProvenanceDrawer({ wsId, recordId, label, contexts, onClose }: ProvenanceDrawerProps) {
  const { data: view, isLoading } = useContextProject(wsId, { topicRecordId: recordId, depth: 'facts' })
  const idx = useMemo(() => indexContexts(contexts), [contexts])

  const facts = useMemo(() => (view ? buildProfile(view, idx) : []).filter((p) => p.subjectRecordId === recordId), [view, idx, recordId])
  const labels = useMemo(() => (view ? buildLabelMap(view.edges, view.entities) : new Map<string, string>()), [view])
  const connections = useMemo(
    () => (view?.edges ?? []).filter((e) => e.object && e.subject === recordId)
      .map((e) => ({ id: e.id, predicate: e.predicate.replace(/[_-]+/g, ' '), to: labels.get(e.object as string) ?? 'someone', trust: e.trust, confidence: e.confidence })),
    [view, labels, recordId],
  )

  return (
    <Sheet label={`why did it know? — ${label}`} mode="modal" onClose={onClose}>
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <p className="text-label-xs uppercase tracking-wide text-muted-foreground">why did it know?</p>
          <h2 className="truncate text-base font-semibold text-foreground">{label}</h2>
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className="ml-auto rounded-md p-1.5 text-muted-foreground hover:bg-muted">
          <Icon icon={X} size="sm" aria-hidden="true" />
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-4">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> reading the deepest tier…</div>
        ) : (
          <>
            <Group title="facts · projected from the graph">
              {facts.length === 0 ? <Empty>No facts at this depth yet.</Empty> : facts.map((f) => {
                const sens = SENSITIVITY_STYLE[f.sensitivity]
                return (
                  <Row key={f.id}>
                    <span className="w-24 shrink-0 text-label-xs uppercase tracking-wide text-muted-foreground">{f.predicate}</span>
                    <span className="min-w-0 flex-1 text-sm text-foreground">{f.value}</span>
                    {f.sensitivity !== 'normal' && <TinyChip className={sens.cls}>{sens.label}</TinyChip>}
                  </Row>
                )
              })}
            </Group>

            <Group title="connections">
              {connections.length === 0 ? <Empty>No relationships at this depth.</Empty> : connections.map((c) => (
                <Row key={c.id}>
                  <span className="text-sm text-muted-foreground">{c.predicate}</span>
                  <span className="text-sm font-medium text-foreground">{c.to}</span>
                </Row>
              ))}
            </Group>

            <Group title="the evidence — re-fetched live (map-not-copy)">
              {[...facts, ...connections].length === 0 ? <Empty>Nothing to trace yet.</Empty> : (
                <ul className="space-y-1.5">
                  {[...facts, ...connections].slice(0, 8).map((e) => {
                    const t = trustStyle((e as { trust?: string }).trust)
                    const conf = (e as { confidence?: number | null }).confidence
                    return (
                      <li key={`ev-${e.id}`} className="flex items-center gap-2 text-sm">
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{'predicate' in e ? e.predicate : ''}</span>
                        {conf != null && <span className="font-mono text-label-xs text-muted-foreground">conf {Number(conf).toFixed(2)}</span>}
                        {t && <TinyChip className={t.cls}>{t.label}</TinyChip>}
                      </li>
                    )
                  })}
                </ul>
              )}
              <p className="mt-3 text-label-xs text-muted-foreground">
                Bodies are read transiently and never stored. &ldquo;Forget this&rdquo; deletes the record and its provenance.
              </p>
            </Group>

            {view?.clamp && view.clamp.hopsClamped > 0 && (
              <p className={cn('mt-2 rounded-md p-2 text-label-xs', WORLD_STYLE.personal.tint, WORLD_STYLE.personal.text)}>
                {view.clamp.hopsClamped} connection(s) sit outside this lens and were not traversed (the projection is walk-clamped at every hop).
              </p>
            )}
          </>
        )}
      </div>
    </Sheet>
  )
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-5">
      <h3 className="mb-2 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      <div className="space-y-1.5">{children}</div>
    </section>
  )
}
function Row({ children }: { children: React.ReactNode }) {
  return <Card className="flex items-center gap-2 px-2.5 py-1.5">{children}</Card>
}
function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}
function TinyChip({ children, className }: { children: React.ReactNode; className?: string }) {
  return <span className={cn('inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-label-xs font-medium', className)}>{children}</span>
}
