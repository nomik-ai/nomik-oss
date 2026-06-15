import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, Card, Icon, Input, cn } from '@nomik/ui'
import { Check, GitMerge, Archive } from 'lucide-react'
import { contextGenesisApi } from '../api/contextGenesisApi'
import { WORLD_STYLE } from '../lib/worldStyle'
import type { ContextRow, World } from '../lib/types'

// Context Genesis (B2 · G5a) — confirm your worlds, then the only questions we ask. Contexts are
// PROPOSED, not imposed (RD2): one-tap keep / merge / archive. Then ≤4 questions total — Q1 was
// consent; Q2 confirms the profile, Q3 sets focus/quiet windows, Q4 a never-touch exclusion. Everything
// else is inferred and one-tap correctable. Answers persist locally; applying them server-side
// (context_prefs · profile Knowledge) lands with B3.

const worldOfKind = (k: ContextRow['kind']): World => (k === 'personal' || k === 'household' ? 'personal' : 'professional')

export function ConfirmWorlds({ wsId, contexts, topProfessional, answers, onAnswer, onDone }: {
  wsId: string
  contexts: ContextRow[]
  topProfessional: string | null
  answers: Record<string, string>
  onAnswer: (q: string, value: string) => void
  onDone: () => void
}) {
  const qc = useQueryClient()
  const [busy, setBusy] = useState<string | null>(null)
  const live = contexts.filter((c) => c.status !== 'archived')

  const act = async (id: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(id)
    try { await fn(); await qc.invalidateQueries({ queryKey: ['ctx-genesis', 'contexts', wsId] }) }
    finally { setBusy(null) }
  }

  const q2 = topProfessional
    ? `You're running ${topProfessional} — billing clients through it. Right?`
    : 'Your worlds are sorted as shown above. Look right?'

  return (
    <Card className="mx-auto w-full max-w-2xl p-6">
      <h1 className="text-xl font-bold text-foreground">I sorted your world into these</h1>
      <p className="mt-1 text-sm text-muted-foreground">Confirm or adjust — one tap each. Nothing is locked in.</p>

      <ul className="mt-4 space-y-2">
        {live.map((c) => {
          const w = WORLD_STYLE[worldOfKind(c.kind)]
          const isBusy = busy === c.id
          return (
            <li key={c.id} className={cn('flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2', c.status === 'active' ? 'border-border' : w.border)}>
              <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[var(--text-size-label-xs)] font-medium', w.tint, w.text)}>
                <Icon icon={w.icon} size="xs" aria-hidden="true" />{c.label}
              </span>
              <span className="text-[var(--text-size-label-xs)] uppercase tracking-wide text-muted-foreground">{c.kind}</span>
              {c.status === 'proposed' && <span className="text-[var(--text-size-label-xs)] text-warning">proposed</span>}
              <div className="ml-auto flex items-center gap-1">
                {c.status === 'proposed' && (
                  <Button size="sm" variant="ghost" disabled={isBusy} onClick={() => act(c.id, () => contextGenesisApi.confirmContext(wsId, c.id))} aria-label={`Keep ${c.label}`}>
                    <Icon icon={Check} size="xs" className="mr-1" aria-hidden="true" />keep
                  </Button>
                )}
                <MergeButton wsId={wsId} ctx={c} candidates={live.filter((x) => x.id !== c.id && worldOfKind(x.kind) === worldOfKind(c.kind))} busy={isBusy} onMerge={(into) => act(c.id, () => contextGenesisApi.mergeContext(wsId, c.id, into))} />
                <Button size="sm" variant="ghost" disabled={isBusy} onClick={() => act(c.id, () => contextGenesisApi.archiveContext(wsId, c.id))} aria-label={`Archive ${c.label}`}>
                  <Icon icon={Archive} size="xs" className="mr-1" aria-hidden="true" />archive
                </Button>
              </div>
            </li>
          )
        })}
        {live.length === 0 && <li><Card padding="none" className="px-3 py-6 text-center text-sm text-muted-foreground">No contexts proposed yet — the sweep is still resolving your worlds.</Card></li>}
      </ul>

      <h2 className="mt-7 text-sm font-semibold text-foreground">The few questions — everything else is inferred</h2>
      <div className="mt-2 space-y-2">
        <Question id="q2" label="Q2">
          <span>{q2}</span>
          <Choice id="q2" value="spot-on" answers={answers} onAnswer={onAnswer}>Spot on</Choice>
          <Choice id="q2" value="edit" answers={answers} onAnswer={onAnswer}>Edit</Choice>
        </Question>
        <Question id="q3" label="Q3">
          <span>Keep <strong className="text-foreground">evenings &amp; weekends</strong> for family — protect them by default?</span>
          <Choice id="q3" value="yes" answers={answers} onAnswer={onAnswer}>Yes</Choice>
          <Choice id="q3" value="no" answers={answers} onAnswer={onAnswer}>No</Choice>
        </Question>
        <Question id="q4" label="Q4">
          <span>Anything I should <strong className="text-foreground">never touch or organize</strong>?</span>
          <Input
            aria-label="Never touch or organize" placeholder="e.g. anything from my doctor…"
            defaultValue={answers.q4 ?? ''} onBlur={(e) => onAnswer('q4', e.target.value)}
            className="mt-1 w-full"
          />
        </Question>
      </div>

      <div className="mt-6 flex justify-end">
        <Button onClick={onDone}>Looks right — continue</Button>
      </div>
    </Card>
  )
}

function MergeButton({ ctx, candidates, busy, onMerge }: { wsId: string; ctx: ContextRow; candidates: ContextRow[]; busy: boolean; onMerge: (into: string) => void }) {
  const [open, setOpen] = useState(false)
  if (candidates.length === 0) return null
  return (
    <div className="relative">
      <Button size="sm" variant="ghost" disabled={busy} aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((v) => !v)} aria-label={`Merge ${ctx.label} into another world`}>
        <Icon icon={GitMerge} size="xs" className="mr-1" aria-hidden="true" />merge
      </Button>
      {open && (
        <ul role="menu" className="absolute right-0 z-[var(--z-popover)] mt-1 min-w-40 rounded-md border border-border bg-popover p-1 shadow-md">
          {candidates.map((t) => (
            <li key={t.id}>
              <button role="menuitem" type="button" onClick={() => { setOpen(false); onMerge(t.id) }} className="w-full rounded px-2 py-1 text-left text-sm hover:bg-muted">
                into {t.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Question({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <Card padding="compact" aria-labelledby={`${id}-lbl`}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <strong id={`${id}-lbl`} className="text-foreground">{label} ·</strong>
        {children}
      </div>
    </Card>
  )
}

function Choice({ id, value, answers, onAnswer, children }: { id: string; value: string; answers: Record<string, string>; onAnswer: (q: string, v: string) => void; children: React.ReactNode }) {
  const active = answers[id] === value
  return (
    <button
      type="button" aria-pressed={active} onClick={() => onAnswer(id, value)}
      className={cn('rounded-md border px-2.5 py-1 text-[var(--text-size-label-xs)] font-medium', active ? 'border-brand/60 bg-brand/10 text-brand-ink' : 'border-border text-muted-foreground hover:bg-muted')}
    >
      {children}
    </button>
  )
}
