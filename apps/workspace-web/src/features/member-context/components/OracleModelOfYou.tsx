import { useState } from 'react'
import { Brain, ChevronDown, ChevronRight, Info, ShieldCheck } from 'lucide-react'
import { Callout, Card, cn, Icon } from '@nomik/ui'
import type { OracleAssumption, OracleModel } from '../types'

// The Oracle's durable model of YOU — glass box (every inference shows the
// evidence behind it), governance-floored (this model never feeds
// evaluation/ranking/reporting per D4/D16), and READ-ONLY in Phase 1.
// Member-edit paths (dismiss assumption, mute topic, raise altitude) wait
// on WS7 Phase 2's `POST .../context/model` round-trip + author-of-edit
// audit. Today the read path is real (workspaces-api `current_model`);
// edits would diverge from a model the Oracle is about to overwrite on
// its next inference pass, so we keep them off until that loop ships.
export function OracleModelOfYou({ model }: { model: OracleModel }) {
  const empty =
    model.patterns.length === 0 &&
    !model.cadence &&
    model.recurringBlockers.length === 0 &&
    model.mutedTopics.length === 0 &&
    model.raisedAltitudes.length === 0

  return (
    <Card padding="default" className="space-y-3">
      <header className="flex items-center gap-2">
        <Icon icon={Brain} className="text-primary" />
        <h3 className="font-semibold text-sm">The Oracle's model of you</h3>
        <span className="text-code-xs text-muted-foreground">glass box · read-only</span>
      </header>

      <GovernanceFloor />

      {empty ? (
        <p className="text-xs text-muted-foreground">
          The Nomik hasn't authored a model of you yet. As it observes how you
          work (chat, board, approvals), it'll write patterns and a cadence
          here — every inference shown with the evidence behind it.
        </p>
      ) : (
        <>
          {model.patterns.length > 0 && (
            <div>
              <div className="text-code-xs uppercase tracking-wide text-muted-foreground">Patterns</div>
              <ul className="mt-1.5 space-y-1.5">
                {model.patterns.map((p) => <AssumptionRow key={p.id} assumption={p} />)}
              </ul>
            </div>
          )}

          {model.cadence && (
            <div className="text-xs">
              <span className="text-code-xs uppercase tracking-wide text-muted-foreground mr-2">Cadence</span>
              {model.cadence}
            </div>
          )}

          {model.recurringBlockers.length > 0 && <ChipRow label="Recurring blockers" items={model.recurringBlockers} />}
          {model.mutedTopics.length > 0 && <ChipRow label="Muted topics" items={model.mutedTopics} />}
          {model.raisedAltitudes.length > 0 && <ChipRow label="Raised altitudes" items={model.raisedAltitudes} />}
        </>
      )}
    </Card>
  )
}

function GovernanceFloor() {
  return (
    <Callout variant="positive" size="sm" className="flex items-start gap-2 text-code-xs">
      <Icon icon={ShieldCheck} size="xs" className="mt-0.5 shrink-0" />
      <span>
        This model serves <em>your</em> focus only. It is never used to evaluate, rank, score, or report on you
        — to your Lead, the org, or anyone else (D4/D16).
      </span>
    </Callout>
  )
}

function AssumptionRow({ assumption }: { assumption: OracleAssumption }) {
  const [open, setOpen] = useState(false)
  return (
    <li className="rounded border border-border/70 bg-background/40">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full text-left px-2.5 py-1.5 hover:bg-accent/40 rounded"
      >
        <div className="flex items-center gap-2 text-sm">
          {open ? <Icon icon={ChevronDown} size="xs" className="text-muted-foreground" /> : <Icon icon={ChevronRight} size="xs" className="text-muted-foreground" />}
          <span className="flex-1">{assumption.text}</span>
          <span className={cn('text-[10.5px] tabular-nums', assumption.confidence >= 0.7 ? 'text-primary' : 'text-muted-foreground')}>
            {Math.round(assumption.confidence * 100)}%
          </span>
        </div>
      </button>
      {open && (
        <div className="px-2.5 pb-2">
          <div className="flex items-center gap-1 text-[10.5px] uppercase tracking-wide text-muted-foreground">
            <Icon icon={Info} size="xs" /> why the Oracle thinks this
          </div>
          <ul className="mt-1 text-xs text-muted-foreground space-y-0.5">
            {assumption.evidence.map((e) => <li key={e}>· {e}</li>)}
          </ul>
        </div>
      )}
    </li>
  )
}

function ChipRow({ label, items }: { label: string; items: string[] }) {
  return (
    <div className="text-xs">
      <div className="text-code-xs uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-1 flex flex-wrap gap-1">
        {items.map((i) => (
          <span key={i} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
            {i}
          </span>
        ))}
      </div>
    </div>
  )
}
