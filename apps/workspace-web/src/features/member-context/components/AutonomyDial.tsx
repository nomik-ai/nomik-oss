import { useId, useState } from 'react'
import { Gauge, Globe2, MoonStar, Plus, X } from 'lucide-react'
import { Button, Checkbox, cn, Slider, Icon } from '@nomik/ui'
import { useUpdatePreferences } from '../hooks/useMemberContext'
import type { Altitude, DetailLevel, MemberPreferences, Modality } from '../types'

const autonomyLabel = (v: number) => (v > 0.66 ? 'nudges allowed' : v > 0.33 ? 'inference only' : 'pull-only')

const ALTITUDE_OPTS: ReadonlyArray<{ value: Altitude; label: string; hint: string }> = [
  { value: 'org', label: 'Org', hint: 'Founder default (D28)' },
  { value: 'squad', label: 'Squad', hint: 'Lead default (D27/D47)' },
  { value: 'task', label: 'Task', hint: 'IC default' },
]
const MODALITY_OPTS: ReadonlyArray<{ value: Modality }> = [{ value: 'skim' }, { value: 'summary' }, { value: 'chat' }]
const DETAIL_OPTS: ReadonlyArray<{ value: DetailLevel }> = [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]

// §2 Preferences row — owner-set, Nomik-tuned (D14). Dial gates inference depth + push (D44).
// D45: personal default toggle stays workspace-isolated; only carries into NEW workspaces.
export function AutonomyDial({ prefs }: { prefs: MemberPreferences }) {
  const { mutate, isPending } = useUpdatePreferences()
  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-4" aria-label="Preferences" aria-busy={isPending}>
      <header className="flex items-center gap-2">
        <Icon icon={Gauge} size="sm" className="text-primary" aria-hidden="true" />
        <h3 className="font-semibold text-sm">Preferences</h3>
        <span className="text-code-xs text-muted-foreground">owner-set · Nomik-tuned</span>
      </header>

      <Row label="Altitude" hint="Where the Oracle curates from">
        <TogglePills groupLabel="Altitude" value={prefs.altitude} options={ALTITUDE_OPTS} onChange={(altitude) => mutate({ altitude })} />
      </Row>

      <Row label="Detail" hint="How much the Oracle expands">
        <TogglePills groupLabel="Detail level" value={prefs.detail} options={DETAIL_OPTS} onChange={(detail) => mutate({ detail })} />
      </Row>

      <Row label="Modality" hint="How you want to consume it">
        <TogglePills groupLabel="Modality" value={prefs.modality} options={MODALITY_OPTS} onChange={(modality) => mutate({ modality })} />
      </Row>

      <Row label="Autonomy dial" hint="Gates Nomik inference + proactive nudges (D44)">
        <AutonomyRange value={prefs.autonomyDial} onCommit={(autonomyDial) => mutate({ autonomyDial })} />
      </Row>

      <Row label="Quiet hours" hint="Nomik goes silent in this window">
        <QuietHoursEditor value={prefs.quietHours} onChange={(quietHours) => mutate({ quietHours })} />
      </Row>

      <Row label="Focus windows" hint="No interruptions during these blocks">
        <FocusWindowsEditor value={prefs.focusWindows} onChange={(focusWindows) => mutate({ focusWindows })} />
      </Row>

      <Row label="Personal default" hint="Carry these prefs into new workspaces (D45)">
        <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
          <Checkbox
            checked={prefs.personalDefault}
            onCheckedChange={(c) => mutate({ personalDefault: c === true })}
            aria-label="Apply these preferences as my cross-workspace starting point"
          />
          <Icon icon={Globe2} size="xs" className="text-muted-foreground" aria-hidden="true" />
          <span className="text-muted-foreground">apply as my cross-workspace starting point</span>
        </label>
      </Row>
    </section>
  )
}

// Local-draft slider: thumb tracks freely during a drag, PUT fires only on
// commit (Radix's onValueCommit — pointer-up / keyboard release), so one
// gesture = one mutation.
function AutonomyRange({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null)
  const labelId = useId()
  const v = draft ?? value
  return (
    <div className="flex items-center gap-3">
      <span id={labelId} className="sr-only">Autonomy dial — gates Nomik inference and proactive nudges</span>
      <Slider
        className="w-40"
        min={0} max={1} step={0.05}
        value={[v]}
        onValueChange={([next]) => setDraft(next)}
        onValueCommit={([next]) => { onCommit(next); setDraft(null) }}
        aria-labelledby={labelId}
        aria-valuetext={`${Math.round(v * 100)} percent — ${autonomyLabel(v)}`}
      />
      <span className="text-xs tabular-nums text-muted-foreground w-10" aria-hidden="true">{Math.round(v * 100)}%</span>
      <span aria-hidden="true" className={cn('text-code-xs', v > 0.5 ? 'text-primary' : 'text-muted-foreground')}>{autonomyLabel(v)}</span>
    </div>
  )
}

function Row({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[140px_1fr] items-start gap-3">
      <div className="pt-1">
        <div className="text-xs font-medium">{label}</div>
        <div className="text-[10.5px] text-muted-foreground">{hint}</div>
      </div>
      {children}
    </div>
  )
}

function TogglePills<T extends string>({ groupLabel, value, options, onChange }: {
  groupLabel: string
  value: T
  options: ReadonlyArray<{ value: T; label?: string; hint?: string }>
  onChange: (v: T) => void
}) {
  return (
    <div role="radiogroup" aria-label={groupLabel} className="flex gap-1">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          title={o.hint}
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded px-2 py-1 text-xs border capitalize',
            value === o.value ? 'border-transparent bg-signature-tint text-signature font-bold' : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground',
          )}
        >
          {o.label ?? o.value}
        </button>
      ))}
    </div>
  )
}

type QuietHours = MemberPreferences['quietHours']
function QuietHoursEditor({ value, onChange }: { value: QuietHours; onChange: (v: QuietHours) => void }) {
  const on = value !== null
  return (
    <div className="inline-flex items-center gap-2 text-sm">
      <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
        <Checkbox
          checked={on}
          onCheckedChange={(c) => onChange(c === true ? { from: '22:00', to: '07:30' } : null)}
          aria-label="Enable quiet hours"
        />
        <Icon icon={MoonStar} size="xs" aria-hidden="true" />
      </label>
      {on && (
        <>
          <TimeInput value={value.from} onChange={(from) => onChange({ ...value, from })} />
          <span className="text-muted-foreground">→</span>
          <TimeInput value={value.to} onChange={(to) => onChange({ ...value, to })} />
        </>
      )}
      {!on && <span className="text-xs text-muted-foreground">off</span>}
    </div>
  )
}

type FocusWindow = MemberPreferences['focusWindows'][number]
const windowKey = (w: FocusWindow) => `${w.from}-${w.to}`

function FocusWindowsEditor({ value, onChange }: { value: FocusWindow[]; onChange: (v: FocusWindow[]) => void }) {
  const [draft, setDraft] = useState<FocusWindow | null>(null)
  const commit = () => {
    if (!draft) return
    const key = windowKey(draft)
    if (value.some((w) => windowKey(w) === key)) { setDraft(null); return }
    onChange([...value, draft])
    setDraft(null)
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {value.length === 0 && !draft && <span className="text-xs text-muted-foreground">none</span>}
      {value.map((w) => {
        const k = windowKey(w)
        return (
          <span key={k} className="inline-flex items-center gap-1 text-xs rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
            {w.from}–{w.to}
            <Button
              variant="ghost" size="icon-xs"
              onClick={() => onChange(value.filter((x) => windowKey(x) !== k))}
              aria-label={`Remove ${w.from}–${w.to}`}
              className="h-4 w-4 hover:text-destructive"
            >
              <Icon icon={X} size="xs" />
            </Button>
          </span>
        )
      })}
      {draft ? (
        <span className="inline-flex items-center gap-1 text-xs">
          <TimeInput value={draft.from} onChange={(from) => setDraft({ ...draft, from })} />
          <span className="text-muted-foreground">→</span>
          <TimeInput value={draft.to} onChange={(to) => setDraft({ ...draft, to })} />
          <Button variant="link" size="xs" onClick={commit} className="h-auto p-0">save</Button>
        </span>
      ) : (
        <button
          onClick={() => setDraft({ from: '09:00', to: '12:00' })}
          className="inline-flex items-center gap-0.5 rounded border border-dashed border-border px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:border-foreground/40"
        >
          <Icon icon={Plus} size="xs" /> add
        </button>
      )}
    </div>
  )
}

function TimeInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <input
      type="time"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-5 rounded border border-input bg-transparent px-1 text-xs tabular-nums focus:outline-none focus:ring-1 focus:ring-ring"
    />
  )
}
