import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Webhook, Server, KeyRound, Monitor, ShieldCheck, ShieldAlert, Check, X, ArrowRight, ArrowLeft, Plus, type LucideIcon } from 'lucide-react'
import { Badge, Button, Card, CardContent, Icon, Input, cn } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useRegisterExternalAgent } from '../hooks/useExternalAgents'
import { looksPrivateHost } from '../lib/externalAgentView'

// next-UX P4 (frame #11) — the External agent 4-step pairing wizard (Lane A: bind-and-run).
//   1 Brain   — which kind of agent (External HTTP is live; the others ship-dark, shown honestly as "Soon")
//   2 Endpoint — label + HTTPS endpoint, with the advisory SSRF hint (the server is the real gate)
//   3 Reach    — the tool/connector keys the agent may invoke (the grantedTools allow-list, enforced at
//                dispatch). Money & destructive actions ALWAYS need human approval regardless (platform policy).
//   4 Review   — confirm, then bind.
// Every step validates before Next; the final Bind hits the existing register API. No fake controls:
// the brain choices that aren't built are disabled, and there's no scope toggle until the backend backs one.

type Brain = 'http' | 'oracle' | 'byo' | 'desktop'
const BRAINS: Array<{ id: Brain; name: string; desc: string; icon: LucideIcon; ready: boolean }> = [
  { id: 'http', name: 'External HTTP', desc: 'An agent at an HTTPS endpoint the crew dispatches work to.', icon: Server, ready: true },
  { id: 'oracle', name: 'Nomik Oracle (hosted)', desc: 'A Nomik-hosted agent — no endpoint to run.', icon: Webhook, ready: false },
  { id: 'byo', name: 'Bring your own key', desc: 'Your OpenAI / Anthropic key, run in-sandbox.', icon: KeyRound, ready: false },
  { id: 'desktop', name: 'Desktop / local', desc: 'An agent on your machine that dials in.', icon: Monitor, ready: false },
]

// Common reach keys to one-click add (real agent tool keys; the messaging trio matches the runtime's
// MESSAGING_TOOLS). The user can also type any custom tool/connector key.
const SUGGESTED_REACH = ['send_message', 'delegate_task', 'broadcast', 'create_goal', 'create_record']

export function ExternalAgentWizard({ wsId, onDone, onCancel }: { wsId: string; onDone: () => void; onCancel: () => void }) {
  const register = useRegisterExternalAgent(wsId)
  const [step, setStep] = useState(1)
  const [brain, setBrain] = useState<Brain>('http')
  const [label, setLabel] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [reach, setReach] = useState<string[]>([])
  const [reachDraft, setReachDraft] = useState('')

  const ep = endpoint.trim()
  const privateWarn = ep.length > 0 && looksPrivateHost(ep)
  const canEndpoint = label.trim().length > 0 && ep.length > 0
  const addReach = (k: string) => { const v = k.trim(); if (v && !reach.includes(v)) setReach((r) => [...r, v]) }
  const onReachKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addReach(reachDraft); setReachDraft('') }
  }

  const bind = () => {
    register.mutate({ label: label.trim(), endpointUrl: ep, grantedTools: reach }, {
      onSuccess: (a) => { toast.success('External agent bound', { description: a.label }); onDone() },
      onError: (err) => toast.error('Could not bind the agent', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <Card className="mt-6">
      <CardContent className="p-4">
        <Stepper step={step} />

        {step === 1 && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {BRAINS.map((b) => (
              <button key={b.id} type="button" disabled={!b.ready} onClick={() => { setBrain(b.id); setStep(2) }}
                aria-pressed={brain === b.id}
                className={cn('flex items-start gap-3 rounded-lg border p-3 text-left transition-colors',
                  b.ready ? 'border-border hover:border-primary/60 hover:bg-muted/40' : 'cursor-not-allowed border-dashed border-border opacity-60',
                  brain === b.id && b.ready && 'border-primary ring-1 ring-primary')}>
                <Icon icon={b.icon} size="sm" className="mt-0.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5"><span className="text-sm font-semibold">{b.name}</span>{!b.ready && <Badge variant="outline" className="text-label-xs">Soon</Badge>}</span>
                  <span className="block text-code-xs text-muted-foreground">{b.desc}</span>
                </span>
              </button>
            ))}
          </div>
        )}

        {step === 2 && (
          <div className="flex flex-col gap-2">
            <Input aria-label="Label" placeholder="Label (e.g. Pricing bot)" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={255} autoFocus />
            <Input aria-label="Endpoint URL" placeholder="https://agent.example.com/hook" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} />
            {privateWarn ? (
              <p className="flex items-center gap-1.5 text-code-xs text-warning"><Icon icon={ShieldAlert} size="xs" /> That looks like an internal address — the bind-time SSRF guard will reject it.</p>
            ) : (
              <p className="flex items-center gap-1.5 text-code-xs text-muted-foreground"><Icon icon={ShieldCheck} size="xs" /> Private / metadata targets are blocked at bind time.</p>
            )}
            <NavRow onBack={() => setStep(1)} onNext={() => setStep(3)} nextDisabled={!canEndpoint} />
          </div>
        )}

        {step === 3 && (
          <div className="flex flex-col gap-3">
            <div>
              <label className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Reach — tools this agent may invoke</label>
              <p className="mt-0.5 text-code-xs text-muted-foreground">Add the tool / connector keys it’s allowed to use. Leave empty for none.</p>
            </div>
            <Input aria-label="Add a reach key" placeholder="Type a tool key, then Enter" value={reachDraft}
              onChange={(e) => setReachDraft(e.target.value)} onKeyDown={onReachKey} />
            {reach.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {reach.map((k) => (
                  <Badge key={k} variant="secondary" className="gap-1 font-mono text-label-xs">
                    {k}
                    <button type="button" aria-label={`Remove ${k}`} onClick={() => setReach((r) => r.filter((x) => x !== k))} className="hover:text-destructive"><Icon icon={X} size="xs" /></button>
                  </Badge>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-code-xs text-muted-foreground">Common:</span>
              {SUGGESTED_REACH.filter((k) => !reach.includes(k)).map((k) => (
                <button key={k} type="button" onClick={() => addReach(k)}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2 py-0.5 font-mono text-label-xs text-muted-foreground hover:border-primary/60 hover:text-foreground">
                  <Icon icon={Plus} size="xs" /> {k}
                </button>
              ))}
            </div>
            <p className="flex items-center gap-1.5 text-code-xs text-consequential"><Icon icon={ShieldCheck} size="xs" /> Money &amp; destructive actions always require your approval — regardless of reach.</p>
            <NavRow onBack={() => setStep(2)} onNext={() => setStep(4)} nextDisabled={false} />
          </div>
        )}

        {step === 4 && (
          <div className="flex flex-col gap-3">
            <dl className="rounded-lg border border-border bg-muted/20 p-3 text-sm">
              <Row label="Type">{BRAINS.find((b) => b.id === brain)?.name}</Row>
              <Row label="Label">{label.trim()}</Row>
              <Row label="Endpoint"><span className="font-mono text-code-xs">{ep}</span></Row>
              <Row label="Reach">{reach.length ? `${reach.length} tool${reach.length === 1 ? '' : 's'}` : 'None'}</Row>
            </dl>
            <div className="flex items-center justify-between gap-2">
              <Button variant="ghost" onClick={() => setStep(3)}><Icon icon={ArrowLeft} size="xs" className="mr-1" /> Back</Button>
              <div className="flex gap-2">
                <Button variant="ghost" onClick={onCancel}>Cancel</Button>
                <Button onClick={bind} disabled={register.isPending}><Icon icon={Check} size="xs" className="mr-1" /> {register.isPending ? 'Binding…' : 'Bind agent'}</Button>
              </div>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function Stepper({ step }: { step: number }) {
  const labels = ['Brain', 'Endpoint', 'Reach', 'Review']
  return (
    <ol className="mb-4 flex items-center gap-1 text-label-xs">
      {labels.map((l, i) => {
        const n = i + 1
        const state = n < step ? 'done' : n === step ? 'current' : 'todo'
        return (
          <li key={l} className="flex items-center gap-1">
            <span className={cn('flex h-5 w-5 items-center justify-center rounded-full text-label-xs',
              state === 'done' ? 'bg-primary text-primary-foreground' : state === 'current' ? 'border border-primary text-primary' : 'border border-border text-muted-foreground')}>
              {state === 'done' ? <Icon icon={Check} size="xs" /> : n}
            </span>
            <span className={cn('uppercase tracking-wider', state === 'todo' ? 'text-muted-foreground' : 'text-foreground')}>{l}</span>
            {n < labels.length && <span className="mx-1 h-px w-5 bg-border" aria-hidden />}
          </li>
        )
      })}
    </ol>
  )
}

function NavRow({ onBack, onNext, nextDisabled }: { onBack: () => void; onNext: () => void; nextDisabled: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <Button variant="ghost" onClick={onBack}><Icon icon={ArrowLeft} size="xs" className="mr-1" /> Back</Button>
      <Button onClick={onNext} disabled={nextDisabled}>Next <Icon icon={ArrowRight} size="xs" className="ml-1" /></Button>
    </div>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1">
      <dt className="text-label-xs uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right">{children}</dd>
    </div>
  )
}
