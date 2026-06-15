// Recipe library — a full workspace surface (not a modal), so it's responsive
// by construction and consistent with Board / Approvals / Workflows: a view
// header with a close top-right, then a master–detail browser over the
// ~1000-recipe catalog. Left: keyboard-navigable result list (debounced server
// search + category chips). Right: a live preview of the highlighted recipe —
// the pitch, what the Oracle will do, which connections are ready vs. need
// connecting, and a glowing Start action. Picking one hands the recipe to
// onKickoff (→ Nomik chat).
//
// T5-native: @nomik/ui primitives + semantic tokens only (no hex). Display title
// in Montserrat ExtraBold (font-display); teal `signature` is the recipe accent;
// `positive`/`warning` carry runnable state; the Start action wears the glow.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useNavigate, useParams } from 'react-router'
import { Search, Check, Plug, Sparkles, CornerDownLeft, ArrowRight, X, TrendingUp, ShieldCheck, Eye } from 'lucide-react'
import { Icon, Skeleton, StateBanner, Tag, TooltipHint, cn } from '@nomik/ui'
import { useRecipes, useRecipeGroups } from '../hooks/useRecipes'
import { ConnectorLogo, ConnectorLogoCluster, connectorLabel } from './ConnectorLogo'
import { AUTONOMY_LABEL, type Recipe } from '../types'
import { extractApiErrorMessage } from '@/shared/api/extractError'

interface RecipesBrowserProps {
  onKickoff: (recipe: Recipe) => void
  onClose: () => void
}

const SETUP_LABEL: Record<Recipe['setup'], string> = { easy: 'Easy setup', medium: 'Medium setup', hard: 'Advanced setup' }
const EXAMPLES = ['unpaid invoices', 'follow up leads', 'book clients', 'reply to reviews']
const subCategory = (c: string) => { const i = c.indexOf('—'); return i >= 0 ? c.slice(i + 1).trim() : c }
const groupOf = (c: string) => c.split('—')[0].trim()
const lowerFirst = (s: string) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s)
// The recipe `flow` is authored as arrow-separated steps ("A → B → C").
const flowSteps = (flow: string) => flow.split('→').map((s) => s.trim()).filter(Boolean)

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-fill-1 px-1 text-label-xs text-muted-foreground">{children}</kbd>
}

export function RecipesBrowser({ onKickoff, onClose }: RecipesBrowserProps) {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [group, setGroup] = useState<string | null>(null)
  const [hi, setHi] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listboxId = useId()
  const optionIdPrefix = useId()

  useEffect(() => { inputRef.current?.focus() }, [])
  useEffect(() => { const t = setTimeout(() => setDebouncedQ(q.trim()), 200); return () => clearTimeout(t) }, [q])
  // Esc closes the surface from anywhere in it (parity with the other surfaces' close).
  useEffect(() => {
    const onEsc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [onClose])

  const groups = useRecipeGroups()
  const { data, isFetching, isError, error, refetch } = useRecipes(debouncedQ, group ?? undefined)
  const rows = useMemo(() => data ?? [], [data])
  const loading = isFetching && rows.length === 0
  const active = rows[Math.min(hi, rows.length - 1)]

  useEffect(() => { if (hi >= rows.length) setHi(Math.max(0, rows.length - 1)) }, [rows.length, hi])

  const activeId = active ? `${optionIdPrefix}-${active.id}` : undefined
  useEffect(() => {
    if (!activeId || !listRef.current) return
    listRef.current.querySelector(`[id="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  // Connectors live in-app now (Manage → Connectors), no console hop.
  const openConnectors = () => navigate(`/workspaces/${wsId}/manage/connectors`)

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => (h + 1) % Math.max(rows.length, 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => (h - 1 + rows.length) % Math.max(rows.length, 1)) }
    else if (e.key === 'Home') { e.preventDefault(); setHi(0) }
    else if (e.key === 'End') { e.preventDefault(); setHi(Math.max(0, rows.length - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); if (active) onKickoff(active) }
  }

  const chipCls = (on: boolean) =>
    cn('h-7 shrink-0 rounded-full px-3 text-xs font-medium transition-colors',
      on ? 'bg-signature-tint text-signature' : 'text-muted-foreground hover:bg-accent hover:text-foreground')

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Header chrome — view header (title + close, the Board/Files pattern) over search + chips. */}
      <div className="grain-hero shrink-0 bg-sidebar [box-shadow:inset_0_-1px_0_var(--border-highlight-soft)]">
        <div className="flex items-center gap-2 px-4 py-2.5">
          <Icon icon={Sparkles} className="text-signature" />
          <span className="text-sm font-semibold text-foreground">Recipes</span>
          <span className="text-xs text-muted-foreground">· start an automation with the Oracle</span>
          <div className="flex-1" />
          <button type="button" onClick={onClose} aria-label="Close recipes"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
            <Icon icon={X} size="sm" />
          </button>
        </div>
        <div className="px-4 pb-3">
          <div className="flex items-center gap-2.5 rounded-lg border border-border bg-fill-1 px-3 focus-within:border-signature focus-within:bg-background">
            <Icon icon={Search} className="shrink-0 text-muted-foreground" />
            {/* eslint-disable-next-line no-restricted-syntax -- bare combobox input: field chrome (border/focus-ring) lives on the parent container; @nomik/ui <Input> would double it. role=combobox + aria + keyboard-nav are wired directly here. */}
            <input
              ref={inputRef}
              value={q}
              onChange={(e) => { setQ(e.target.value); setHi(0) }}
              onKeyDown={onKeyDown}
              placeholder="Search 1,000 recipes…"
              aria-label="Search recipes"
              role="combobox" aria-controls={listboxId} aria-expanded={rows.length > 0}
              aria-autocomplete="list" aria-activedescendant={activeId}
              className="h-11 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground/70"
            />
          </div>
          {/* Wrap (not horizontal-scroll) so every category is visible + reachable;
              caps at ~3 rows then scrolls vertically with a real scrollbar. */}
          <div className="mt-2.5 flex max-h-24 flex-wrap items-center gap-1.5 overflow-y-auto pr-1">
            <button type="button" aria-pressed={group === null} className={chipCls(group === null)} onClick={() => { setGroup(null); setHi(0) }}>All</button>
            {groups.map((g) => (
              <button key={g} type="button" aria-pressed={group === g} className={chipCls(group === g)} onClick={() => { setGroup((p) => (p === g ? null : g)); setHi(0) }}>{g}</button>
            ))}
          </div>
        </div>
      </div>

      {/* Body — master/detail */}
      <div className="flex min-h-0 flex-1">
        {/* LEFT — list */}
        <div className="flex w-full flex-col md:w-[420px] md:shrink-0 md:border-r md:border-border lg:w-[460px]">
          <div ref={listRef} role="listbox" id={listboxId} aria-label="Recipes" className="min-h-0 flex-1 overflow-y-auto p-2">
            {isError ? (
              <div className="px-3 py-6">
                <StateBanner
                  tone="error"
                  title="Couldn’t load recipes"
                  body={extractApiErrorMessage(error)}
                  action={{ label: 'Retry', onClick: () => void refetch() }}
                />
              </div>
            ) : loading ? (
              Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                  <Skeleton className="h-6 w-6 shrink-0 rounded-full" />
                  <span className="flex-1 space-y-1.5">
                    <Skeleton className="h-3 w-2/3" />
                    <Skeleton className="h-2.5 w-2/5" />
                  </span>
                </div>
              ))
            ) : rows.length === 0 ? (
              <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
                <span className="grid h-11 w-11 place-items-center rounded-full bg-signature-tint"><Icon icon={Sparkles} className="text-signature" /></span>
                <p className="text-sm text-muted-foreground">{debouncedQ ? <>No recipes match “<span className="text-foreground">{debouncedQ}</span>”.</> : 'No recipes here yet.'}</p>
                <div className="flex flex-wrap justify-center gap-1.5">
                  {EXAMPLES.map((ex) => (
                    <button key={ex} type="button" onClick={() => { setQ(ex); setGroup(null); setHi(0) }} className="rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-signature hover:text-signature">{ex}</button>
                  ))}
                </div>
              </div>
            ) : (
              rows.map((r, idx) => {
                const on = idx === Math.min(hi, rows.length - 1)
                return (
                  <div
                    key={r.id} role="option" id={`${optionIdPrefix}-${r.id}`} aria-selected={on}
                    onClick={() => setHi(idx)}
                    className={cn(
                      'flex cursor-pointer items-center gap-3 rounded-lg border-l-2 px-2.5 py-2.5 transition-colors',
                      on ? 'border-signature bg-signature-tint' : 'border-transparent hover:bg-accent',
                    )}
                  >
                    <span className={cn('grid h-6 w-6 shrink-0 place-items-center rounded-full',
                      r.runnable ? 'bg-positive-tint text-positive' : 'bg-warning-tint text-warning-ink')}
                      title={r.runnable ? 'Ready to run with your connectors' : 'Needs setup before it can run'}>
                      <Icon icon={r.runnable ? Check : Plug} size="xs" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">{r.name}</span>
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">{subCategory(r.category)} · {SETUP_LABEL[r.setup]}</span>
                    </span>
                    {r.connectorKinds.length > 0
                      ? <ConnectorLogoCluster kinds={r.connectorKinds} size={14} max={3} className="shrink-0" />
                      : <Icon icon={CornerDownLeft} size="xs" className={cn('shrink-0 transition-opacity', on ? 'text-signature opacity-100' : 'opacity-0')} />}
                  </div>
                )
              })
            )}
          </div>
          <div className="hidden shrink-0 items-center gap-3 border-t border-border px-3 py-1.5 text-label-xs text-muted-foreground md:flex">
            <span className="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> navigate</span>
            <span className="flex items-center gap-1"><Kbd>↵</Kbd> start</span>
            <span className="flex items-center gap-1"><Kbd>esc</Kbd> close</span>
          </div>
        </div>

        {/* RIGHT — live preview (desktop) */}
        <div className="hidden min-h-0 flex-1 flex-col bg-background md:flex">
          {active ? (
            <RecipePreview key={active.id} recipe={active} onStart={() => onKickoff(active)} onConnect={openConnectors} />
          ) : (
            <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
              {loading ? '' : 'Pick a recipe to preview it.'}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function RecipePreview({ recipe: r, onStart, onConnect }: { recipe: Recipe; onStart: () => void; onConnect: () => void }) {
  const connected = r.connectorKinds.filter((k) => !r.missingConnectors.includes(k))
  const steps = flowSteps(r.flow)

  return (
    <div className="flex min-h-0 flex-1 animate-rise-in flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto p-7 lg:p-9">
        <div className="flex items-center justify-between gap-3">
          <span className="text-label-xs font-semibold uppercase tracking-wide text-signature-ink">{groupOf(r.category)}</span>
          <span className="flex items-center gap-0.5" title={`Tends to be high-value (${r.paidHook}/5)`} aria-hidden>
            {Array.from({ length: 5 }).map((_, i) => (
              <span key={i} className={cn('h-1 w-3 rounded-full', i < r.paidHook ? 'bg-signature' : 'bg-fill-3')} />
            ))}
          </span>
        </div>

        <h2 className="mt-2 font-display text-3xl leading-tight tracking-tight text-foreground">{r.name}</h2>
        {r.whoFor && <p className="mt-1.5 text-xs text-muted-foreground">For {lowerFirst(r.whoFor)}</p>}
        {r.connectorKinds.length > 0 && <ConnectorLogoCluster kinds={r.connectorKinds} size={20} max={6} className="mt-3" />}

        {/* THE PROBLEM */}
        {r.pain && (
          <section className="mt-5">
            <p className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">The problem</p>
            <p className="mt-2 border-l-2 border-warning-border pl-3.5 text-sm italic leading-normal text-foreground/85">{r.pain}</p>
            {r.proof && <p className="mt-2 text-xs leading-normal text-muted-foreground">{r.proof}</p>}
          </section>
        )}

        {/* HOW IT WORKS — the recipe's real arrow-separated steps */}
        <section className="mt-5">
          <p className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">How it works</p>
          {steps.length > 1 ? (
            <ol className="mt-2.5 space-y-2.5">
              {steps.map((s, i) => (
                <li key={i} className="flex items-start gap-3">
                  <Tag tone="signature" className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full font-bold">{i + 1}</Tag>
                  <span className="text-sm leading-snug text-foreground/90">{s}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="mt-2 text-sm leading-normal text-foreground/90">{r.flow}</p>
          )}
          {r.agentsDo && <p className="mt-3 text-xs leading-normal text-muted-foreground">{r.agentsDo}</p>}
        </section>

        {/* WHAT YOU GET */}
        {r.value && (
          <section className="mt-5">
            <p className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">What you get</p>
            <div className="mt-2 flex items-start gap-2.5 rounded-lg bg-positive-tint px-3.5 py-3">
              <Icon icon={TrendingUp} size="sm" className="mt-0.5 shrink-0 text-positive-ink" />
              <p className="text-sm leading-normal text-positive-ink">{r.value}</p>
            </div>
          </section>
        )}

        {/* WHAT YOU'LL SEE — the lived, day-to-day experience */}
        {r.whatYoullSee && (
          <section className="mt-5">
            <p className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">What you'll see</p>
            <div className="mt-2 flex items-start gap-2.5 rounded-lg bg-fill-1 px-3.5 py-3">
              <Icon icon={Eye} size="sm" className="mt-0.5 shrink-0 text-signature-ink" />
              <p className="text-sm leading-normal text-foreground/85">{r.whatYoullSee}</p>
            </div>
          </section>
        )}

        {/* WHAT IT NEEDS — connections + the trust level (always shown) */}
        <section className="mt-5">
          <p className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">What it needs</p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {connected.map((k) => (
              <span key={k} className="inline-flex items-center gap-1.5 rounded-full bg-positive-tint px-2 py-1 text-xs text-positive-ink">
                <ConnectorLogo kind={k} size={13} /> {connectorLabel(k)} <Icon icon={Check} size="xs" />
              </span>
            ))}
            {r.missingConnectors.map((k) => (
              <TooltipHint key={k} label="Open Integrations to connect">
                <button type="button" onClick={onConnect} aria-label="Open Integrations to connect"
                        className="inline-flex items-center gap-1.5 rounded-full bg-warning-tint px-2 py-1 text-xs text-warning-ink transition-opacity hover:opacity-80">
                  <ConnectorLogo kind={k} size={13} /> {connectorLabel(k)} <span className="opacity-70">· connect</span>
                </button>
              </TooltipHint>
            ))}
            {r.unsupportedTools.map((t) => (
              <TooltipHint key={t} label="No connector yet — the Oracle will use the web or ask you">
                <span className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-1 text-xs text-muted-foreground" aria-label="No connector yet — the Oracle will use the web or ask you">
                  {t} <span className="opacity-70">· soon</span>
                </span>
              </TooltipHint>
            ))}
            <TooltipHint label="How much the agents do on their own before checking with you">
              <span className="inline-flex items-center gap-1 rounded-full bg-fill-1 px-2 py-1 text-xs text-muted-foreground" aria-label="How much the agents do on their own before checking with you">
                <Icon icon={ShieldCheck} size="xs" /> {AUTONOMY_LABEL[r.autonomy]}
              </span>
            </TooltipHint>
          </div>
        </section>
      </div>

      <div className="shrink-0 border-t border-border p-4 lg:px-9">
        <button
          type="button" onClick={onStart}
          className="group flex w-full items-center justify-center gap-2 rounded-lg bg-signature px-4 py-3 text-sm font-semibold text-signature-foreground shadow-[var(--signature-glow)] transition-[filter] hover:brightness-110"
        >
          Start with the Oracle
          <Icon icon={ArrowRight} size="sm" className="transition-transform group-hover:translate-x-0.5" />
        </button>
        <p className="mt-2 text-center text-label-xs text-muted-foreground">Opens in #general — connect &amp; confirm before anything runs.</p>
      </div>
    </div>
  )
}
