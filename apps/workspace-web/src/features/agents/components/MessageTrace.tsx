import { useState } from 'react'
import { ChevronRight, ChevronDown } from 'lucide-react'
import { Icon, TooltipHint } from '@nomik/ui'
import { ChatMarkdown } from './ChatMarkdown'
import type { SkillRef, TraceLine } from '../types'

// Common shape satisfied by both a live overlay Turn and a durable MessageTrace.
export interface TraceView {
  lines: TraceLine[]
  tools: number
  costUsd?: number
  // Team skills applied to this turn — surfaced as "skill used" chips on the reply (MessageRow), and
  // as 'skill'-kind lines inside the expanded trace below.
  skills?: SkillRef[]
  // Per-turn reliability telemetry (M3/M8/M9). Rendered inline in the summary so the operator
  // can read "model thinking" vs "scaffolding" without expanding the trace. See
  // docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md F6.
  latencyMs?: number
  ttftMs?: number
  cacheHitRate?: number // 0–1
}

// Compact ms → human duration. Sub-1s shows ms; 1s+ shows seconds with one decimal.
function fmtMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

// T5 SPACING_AND_LAYOUT_SPEC.md §6 — the Glass-Box Trace.
//   mono 11 (text-code-xs) · ink-3 · lines gap 4 · dot 6 + gap 7
// "Dots are tiny status: --positive=success, --brand=cost/timing, --negative=error"
// Tool steps render with a positive dot by default (most succeed; errors would
// surface in the body via the message status). Narration uses a muted ink-3 dot
// to read as ambient context, not an event. The icon-based variant we used
// previously was richer but louder; spec doctrine #4 says "status reads through
// COLOR, not motion" — and by extension, color > glyph when both convey the
// same status. The dot is calmer in a multi-message feed.

function dotClass(line: TraceLine): string {
  if (line.kind === 'tool') return 'bg-positive'
  // A team skill applied this turn — brand cyan so it reads as a first-class, distinct-from-tool signal.
  if (line.kind === 'skill') return 'bg-brand'
  if (line.kind === 'result') return line.ok === false ? 'bg-negative' : 'bg-info'
  return 'bg-ink-3'
}

export function TraceLines({ lines, actorName }: { lines: TraceLine[]; actorName?: (id: string) => string }) {
  return (
    // Lines stacked with 4px gap (space-y-1) per spec §6.
    <div className="space-y-1 font-mono text-code-xs text-ink-3 leading-snug">
      {lines.map((l, i) => (
        <div key={i} className="flex flex-col gap-[2px]">
        <div className="flex items-start gap-[7px]">
          {/* Dot vertically optically-centers against 11px mono text. Mono line
              height (leading-snug 1.375 × 11 ≈ 15.1px line box) puts the text
              visual center at ~7.5px down; a 6px dot top-offset by 4.5px puts
              its center at 7.5px. Round to mt-[4.5px] → mt-[5px] (browsers
              snap fractional px to integer anyway). Optical centering per §10
              law 5: "the eye judges; we serve the eye." */}
          <span
            aria-hidden="true"
            className={`shrink-0 rounded-full mt-[5px] ${dotClass(l)}`}
            style={{ width: 6, height: 6 }}
          />
          {l.kind === 'tool' || l.kind === 'result' || l.kind === 'skill' ? (
            <span className="break-words whitespace-pre-wrap">{l.label}{l.detail ? ` ${l.detail}` : ''}</span>
          ) : (
            // Interim narration — render markdown so **bold**/`code` don't show literally.
            <ChatMarkdown className="text-code-xs leading-snug [&_p]:my-0">{l.label}</ChatMarkdown>
          )}
        </div>
        {/* CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the provenance chip: when
            a connector tool_use acted on behalf of a human, show whose identity it used. The name is
            resolved against the viewer's own roster (actorName); absent ⇒ an honest no-name signal,
            never a raw UUID. THIS is "a name on every action" made visible where the agent acts. */}
        {l.actingPrincipalId && (
          <div className="ml-[13px] flex items-center gap-1 text-code-xs text-ink-3/80">
            <span aria-hidden="true">🔑</span>
            <span>
              acting as <span className="font-medium text-ink-2">{actorName?.(l.actingPrincipalId) || 'a member'}</span>
            </span>
          </div>
        )}
        </div>
      ))}
    </div>
  )
}

function summary(t: TraceView): string {
  const parts = ['thought']
  if (t.tools > 0) parts.push(`${t.tools} tool${t.tools === 1 ? '' : 's'}`)
  // Total turn latency (M9). Show TTFT (M8) alongside ONLY when meaningfully smaller than total
  // — i.e. when tool loops add real time on top of the model's initial response. Equal values
  // mean a single-response turn; surfacing TTFT separately would just clutter.
  if (typeof t.latencyMs === 'number' && t.latencyMs > 0) {
    const showTtft = typeof t.ttftMs === 'number' && t.ttftMs > 0 && t.latencyMs - t.ttftMs > 100
    parts.push(showTtft ? `${fmtMs(t.latencyMs)} (ttft ${fmtMs(t.ttftMs!)})` : fmtMs(t.latencyMs))
  }
  if (typeof t.cacheHitRate === 'number' && t.cacheHitRate > 0) {
    parts.push(`${Math.round(t.cacheHitRate * 100)}% cache`)
  }
  if (typeof t.costUsd === 'number' && t.costUsd > 0) parts.push(`$${t.costUsd.toFixed(4)}`)
  return parts.join(' · ')
}

// The DURABLE "watch it think" trace under a message — this is what survives a refresh (the live
// streaming overlay does not). The summary chip ("thought · N tools · …") stays ALWAYS visible so
// the glass box and its cost are never hidden (LAYOUT_AND_UX §5); the step body is collapsed by
// default and the operator expands a turn on demand. Renders nothing only when there is genuinely
// nothing to show — no recorded step AND no booked cost. A pure messaging-tool turn has 0 lines
// (the send IS the bubble) but still costs the operator; render the summary chip without the
// expand affordance so the cost stays visible even when there's no body to open.
export function BoundTrace({ turn, onFull, actorName }: { turn: TraceView; onFull?: () => void; actorName?: (id: string) => string }) {
  const [open, setOpen] = useState(false)
  const hasCost = typeof turn.costUsd === 'number' && turn.costUsd > 0
  const hasMetrics = typeof turn.latencyMs === 'number' && turn.latencyMs > 0
  if (turn.lines.length === 0 && !hasCost && !hasMetrics) return null
  const expandable = turn.lines.length > 0
  return (
    <div className="my-1">
      <div className="flex items-center gap-2">
        {expandable ? (
          <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-1 text-code-xs text-muted-foreground hover:text-foreground">
            {open ? <Icon icon={ChevronDown} size="xs" /> : <Icon icon={ChevronRight} size="xs" />}
            {summary(turn)}
          </button>
        ) : (
          <span className="text-code-xs text-muted-foreground">{summary(turn)}</span>
        )}
        {onFull && (
          <TooltipHint label="Open this agent's full event stream">
            <button onClick={onFull} className="text-code-xs text-primary hover:underline">↗ full trace</button>
          </TooltipHint>
        )}
      </div>
      {expandable && open && <div className="mt-1 pl-3 border-l border-border"><TraceLines lines={turn.lines} actorName={actorName} /></div>}
    </div>
  )
}
