import { useState, useEffect, useMemo, type FormEvent } from 'react'
import { ArrowRight, Bot, Sparkles, Wand2, Plug } from 'lucide-react'
import {
  Icon, Button, Badge, Input, cn,
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@nomik/ui'
import { SquadPicker } from '@/features/templates/components/SquadPicker'
import { useAuthStore } from '@/features/auth/stores/authStore'
import type { FleetTemplate } from '@/features/templates/types'
import type { InstantiateResult } from '@/features/templates/api/instantiateTemplate'
import { proposeTemplate, type TemplateProposal } from '../../lib/proposeTemplate'
import { enrichDomain } from '../../lib/enrichDomain'

interface Props {
  templates: FleetTemplate[]
  template: FleetTemplate | null
  result: InstantiateResult | null
  currentWorkspaceName?: string
  onPick: (t: FleetTemplate) => void
  onInstantiated: (r: InstantiateResult) => void
  onAdvance: () => void
  // D26 magic input — the description the founder typed (lifted to the wizard so the goal step can
  // echo it). The wizard owns the value; this step reads it back to keep the hero in sync.
  description?: string
  onDescribe?: (description: string) => void
}

// D26 — the magic-input hero: one line about the business → propose the best-fit squad from the
// LIVE catalog (deterministic; see lib/proposeTemplate) + the rationale, auto-selecting it. The
// grid stays below as "or pick yourself" — the proposal is a head start, never a lock-in.
function MagicInput({
  templates, description, onDescribe, onPick,
}: { templates: FleetTemplate[]; description: string; onDescribe: (d: string) => void; onPick: (t: FleetTemplate) => void }) {
  // Magic moment — the instant we know your email domain we enrich it (local, fail-soft) into a likely
  // industry + stack and pre-suggest a squad, before you type a word. Typing refines it.
  const email = useAuthStore((s) => s.user?.email)
  const enrichment = useMemo(() => enrichDomain(email), [email])
  const [draft, setDraft] = useState(description)
  const [proposal, setProposal] = useState<TemplateProposal | null>(null)
  const [source, setSource] = useState<'domain' | 'typed' | null>(null)
  const [missed, setMissed] = useState(false)
  const [autoTried, setAutoTried] = useState(false)

  // Auto-propose from the domain alone (once, only with an industry signal, only before the user acts).
  useEffect(() => {
    if (autoTried || description.trim() || enrichment.intentTokens.length === 0) return
    setAutoTried(true)
    const p = proposeTemplate('', templates, enrichment.intentTokens)
    if (p) { setProposal(p); setSource('domain'); onPick(p.template) }
  }, [autoTried, description, enrichment.intentTokens, templates, onPick])

  const propose = (e: FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text) return
    onDescribe(text)
    const p = proposeTemplate(text, templates, enrichment.intentTokens)
    setProposal(p)
    setSource(p ? 'typed' : null)
    setMissed(!p)
    if (p) onPick(p.template)
  }

  const showEnrichment = !enrichment.personal && (!!enrichment.industry || enrichment.stack.length > 0)

  return (
    <Card className="border-signature/40 bg-signature-tint/20">
      <CardContent className="space-y-3 p-4">
        {showEnrichment && (
          <div className="rounded-lg border border-signature/30 bg-card/60 p-3">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <Icon icon={Sparkles} size="sm" className="text-signature" />
              {enrichment.industry
                ? <>Looks like a <span className="text-signature">{enrichment.industry}</span> team</>
                : <>From <span className="font-mono text-code-xs">{enrichment.domain}</span></>}
            </p>
            {enrichment.connectors.length > 0 && (
              <div className="mt-2">
                <p className="text-code-xs text-muted-foreground">Teams like yours usually run:</p>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {enrichment.connectors.map((c) => (
                    <Badge key={c.kind} variant="outline" className="text-label-xs" title={c.rationale}>{c.label}</Badge>
                  ))}
                </div>
                <p className="mt-1.5 flex items-center gap-1 text-code-xs text-muted-foreground/70">
                  <Icon icon={Plug} size="xs" /> Connect these in Integrations whenever you’re ready — nothing’s linked yet.
                </p>
              </div>
            )}
          </div>
        )}
        <form onSubmit={propose} className="space-y-2">
          <label htmlFor="onboard-magic" className="flex items-center gap-1.5 text-sm font-medium">
            <Icon icon={Wand2} size="sm" className="text-signature" />
            In one line — what does your business do?
          </label>
          <div className="flex gap-2">
            <Input
              id="onboard-magic"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="e.g. I’m building a SaaS app and need to ship features fast"
              maxLength={200}
            />
            <Button type="submit" disabled={!draft.trim()} className="shrink-0">Suggest a squad</Button>
          </div>
        </form>
        {proposal && (
          <p className="text-sm text-muted-foreground">
            <Icon icon={Sparkles} size="xs" className="mr-1 inline text-signature" />
            <span className="font-medium text-foreground">{proposal.template.name}</span> looks right
            {source === 'typed' && proposal.matched.length > 0
              ? <> — you mentioned {proposal.matched.slice(0, 4).map((m) => `“${m}”`).join(', ')}</>
              : source === 'domain' && enrichment.industry
                ? <> for a {enrichment.industry} team</>
                : null}.
            {' '}Tweak the squad below, or pick another.
          </p>
        )}
        {missed && (
          <p className="text-sm text-muted-foreground">
            Couldn’t match that to a squad — pick a starting point below, or start blank and tell the Oracle in chat.
          </p>
        )}
      </CardContent>
    </Card>
  )
}

// A compact selectable row for the right rail — denser than TemplateCard
// (which the gallery uses) so the full type list fits beside the main pane.
function TemplateTypeRow({
  template, selected, onSelect,
}: { template: FleetTemplate; selected: boolean; onSelect: (t: FleetTemplate) => void }) {
  const disabled = !template.available
  const count = template.spec.agents.length
  const isBlank = template.available && count === 0
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={() => onSelect(template)}
      className={cn(
        'flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors',
        !disabled && 'hover:border-signature/60',
        selected ? 'border-signature bg-signature/5 ring-1 ring-signature' : 'border-border',
        disabled && 'cursor-not-allowed opacity-60',
      )}
    >
      <span className="min-w-0">
        <span className="flex items-center gap-2 text-sm font-medium">
          <Icon icon={isBlank ? Sparkles : Bot} size="sm" />
          {template.name}
        </span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{template.tagline}</span>
      </span>
      {template.available ? (
        count > 0 ? <Badge variant="secondary">{count}</Badge> : <Badge variant="outline">Empty</Badge>
      ) : (
        <Badge variant="outline">Soon</Badge>
      )}
    </button>
  )
}

// Step 1 — master/detail: pick a starting fleet on the right rail, build the
// chosen squad in the main pane. Once the fleet is seeded (`result` set), the
// picker is hidden so a Back-then-pick-something-else can't duplicate agents.
// Restart at the top is the explicit escape hatch to start fresh.
export function StepPickTemplate({
  templates, template, result, currentWorkspaceName,
  onPick, onInstantiated, onAdvance, description = '', onDescribe,
}: Props) {
  if (result) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">{template?.name ?? 'Fleet'} created</CardTitle>
          <CardDescription>
            {result.created.length} agent{result.created.length === 1 ? '' : 's'} ready in
            {' '}{currentWorkspaceName ?? 'your workspace'}.
            {result.failed.length > 0 && ` ${result.failed.length} failed (${result.failed.map((f) => f.badge).join(', ')}).`}
            {' '}To pick a different template, use Restart at the top.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="default" onClick={onAdvance}>Continue<Icon icon={ArrowRight} size="sm" className="ml-2" /></Button>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Pick a starting point</h2>
        <p className="text-sm text-muted-foreground">
          Describe your business and we’ll suggest a squad — or choose one on the right. The "Engineering" template is the proven default.
        </p>
      </div>

      {/* D26 auto-propose hero — only when the wizard wired the describe handler. */}
      {onDescribe && <MagicInput templates={templates} description={description} onDescribe={onDescribe} onPick={onPick} />}

      <div className="grid gap-4 lg:grid-cols-[1fr_240px]">
        {/* Main pane — the chosen squad. */}
        <div className="order-2 lg:order-1">
          {template ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">{template.name} squad</CardTitle>
                <CardDescription>
                  {template.spec.agents.length > 0
                    ? `${template.spec.summary} Pick who joins — uncheck anyone you don't need yet.`
                    : 'Nothing to seed — this workspace starts blank.'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {template.spec.agents.length > 0 ? (
                  <SquadPicker
                    key={template.id}
                    template={template}
                    ctaLabel="Create squad"
                    onComplete={onInstantiated}
                  />
                ) : (
                  <Button variant="default" onClick={() => onInstantiated({ created: [], failed: [] })}>
                    Continue<Icon icon={ArrowRight} size="sm" className="ml-2" />
                  </Button>
                )}
              </CardContent>
            </Card>
          ) : (
            <Card className="border-dashed">
              <CardContent className="py-16 text-center text-sm text-muted-foreground">
                Select a starting point to preview its squad.
              </CardContent>
            </Card>
          )}
        </div>

        {/* Right rail — type selector. */}
        <aside className="order-1 space-y-2 lg:order-2">
          {templates.map((t) => (
            <TemplateTypeRow key={t.id} template={t} selected={template?.id === t.id} onSelect={onPick} />
          ))}
        </aside>
      </div>
    </div>
  )
}
