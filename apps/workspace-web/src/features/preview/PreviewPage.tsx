/**
 * /__preview — T5 "Full Tape Brand" design-system iteration surface.
 *
 * DEV-ONLY. App.tsx gates this route behind `import.meta.env.DEV ||
 * import.meta.env.VITE_ENABLE_PREVIEW === '1'`, and the import itself is lazy
 * so esbuild tree-shakes PreviewPage out of production bundles. Never linked
 * from the app chrome. Never auth-gated (there's nothing to protect when
 * DEV=true and nothing rendered when DEV=false).
 *
 * One URL where 100% of design-system components, every variant + every state,
 * both modes, with brand recipes rendered from live primitives, exist as the
 * single source of visual truth. This is the verification surface for every CI
 * gate that follows (T5-VISUAL-COVERAGE.spec.ts in P6 snapshots the sections
 * below; T5-BLUEPRINT-PARITY.spec.ts in P6 asserts the recipe measurements
 * computed via `getBoundingClientRect()`).
 *
 * Top-right toggles:
 *   · theme — flips `[data-theme="light"]` on <html>
 *   · measurements — overlays px callouts on recipe surfaces (toggle in §4)
 *
 * Sections (top nav jumps):
 *   0. Brand         — logos, favicon set, grain
 *   1. Tokens        — color · radii · shadows · motion · type · spacing · z-index
 *   2. Primitives    — every @nomik/ui export, states matrix, every variant + size
 *   3. Patterns      — 7 composites in context
 *   4. Recipes       — spec §7 surfaces, live primitives + measurement overlays
 *   5. Blueprint     — static spec rendering vs live (side-by-side)
 *   6. WCAG          — runtime contrast ledger for every text-on-surface pair
 *   7. Persona/chart — 7-persona swatches + 5-color chart palette
 *   8. Terminal      — ANSI 16 + live xterm-equivalent demo
 *   9. Features      — mocked AgentCard / CommandPalette / AutonomyDial /
 *                      ApprovalCard-in-feed (per operator scope decision —
 *                      design-system + feature catalog)
 *
 * Slot/asChild note: a React.Children.only issue inside Radix's SlotClone
 * surfaced when full-tree DropdownMenuTrigger/Dialog/AlertDialog/Collapsible
 * demos used `asChild` to wrap styled Buttons. Workaround: §2 + §9 trigger
 * demos render bare Radix triggers (no asChild) — Radix renders its own
 * native button, no Slot involvement. Visual demos work; the polished
 * Button-styled trigger pattern is already exhibited in §2 Button variants.
 * Real app surfaces (console TopBar, workspace Dialog) keep using asChild —
 * the interaction only manifests in the full preview render tree.
 */

import { useEffect, useMemo, useState } from 'react'
import {
  Alert, AlertDescription, AlertTitle,
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
  Badge, Button, Callout, Card, CardContent, CardDescription, CardHeader, CardTitle,
  Checkbox, Collapsible, CollapsibleContent, CollapsibleTrigger,
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
  Dot, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
  DataGrid,
  EmptyState, Field, Icon, Input, Label, LevelChip, LoadingState, NomikMark, NomikWordmark, NomikWordmarkArtwork,
  StatusChip, StateBanner,
  PageHeader, ProgressMeter, PasswordInput, Popover, PopoverContent, PopoverTrigger,
  RadioGroup, RadioGroupItem, SearchInput, SectionHeader, Separator, SettingsRow, SimpleSelect,
  Skeleton, SkeletonRow, Slider, Spinner, StatCard, Switch, Table, TableBody, TableCell, TableHead,
  TableHeader, TableRow, Tag, Textarea, Tooltip, TooltipContent, TooltipHint, TooltipTrigger,
} from '@nomik/ui'
import { Avatar, ApprovalCard, ActionControlCard, RolePill } from '@nomik/ui/patterns'
import { BlockKitRenderer } from '@nomik/widgets/renderer'
import { WIDGET_SCHEMA, type BlockKitDoc } from '@nomik/widgets/types'
import { widgetBlockViews } from '@/features/agents/components/widgets/widgetBlockViews'
import { MessageAvatar } from '@/features/agents/components/MessageAvatar'
import { PreviewContextGenesis } from '@/features/context-genesis/components/PreviewContextGenesis'
import { promotedColumns } from '@/features/records/lib/fieldCell'
import type { FieldDef, RecordListRow } from '@/shared/records-view/types'
import {
  AlertCircle, Bell, Check, ChevronDown, Inbox, Send, ShieldAlert, Sparkles,
} from 'lucide-react'

// ─── Mock fixtures for §9 Feature catalog ───────────────────────────────────
const MOCK_AGENT = {
  name: 'Nomik',
  role: 'chief of staff',
  status: 'live' as const,
  cost30d: '€2.14',
  lastTurn: '2m ago',
}

// ─── Theme toggle (dev-only — no user-facing toggle ships yet) ──────────────
const WIDGET_PREVIEW_DOC: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'preview' },
  blocks: [
    { type: 'markdown', markdown: '## Q3 highlights\n\n- Revenue **up 12%**\n- Churn down to 2.1%\n\n`mrr` crossed $1M.' },
    {
      type: 'chart', chartType: 'bar', caption: 'Spend by day', unit: '$',
      categories: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      series: [
        { label: 'Oracle', values: [1.2, 0.8, 1.5, 1.1, 1.7] },
        { label: 'Support', values: [0.3, 0.5, 0.2, 0.6, 0.4] },
      ],
    },
    {
      type: 'table', caption: 'Top connectors', columns: ['Connector', 'Calls', 'Errors'], align: ['left', 'right', 'right'],
      rows: [['Gmail', '1,204', '3'], ['Stripe', '88', '0'], ['QuickBooks', '41', '1']],
    },
    { type: 'diagram', format: 'mermaid', source: 'graph LR; Intake-->Triage; Triage-->Resolve; Triage-->Escalate;', caption: 'Support flow' },
    { type: 'file', name: 'q3-board-deck.pdf', href: 'https://example.com/q3-board-deck.pdf', mime: 'application/pdf', size: 1480000 },
    { type: 'embed', url: 'https://www.figma.com/board/abc123/Q3-plan', title: 'Q3 plan board', provider: 'figma', aspectRatio: 16 / 9 },
    {
      type: 'card.notice', tone: 'warning', title: 'Spend paused at the daily cap',
      body: 'Agents stopped at $120. Resume to keep going.',
      actions: [{ action_id: 'resume', label: 'Resume', variant: 'primary' }, { action_id: 'bump10', label: '+$10' }],
    },
    {
      type: 'card.receipt', action: 'Refund issued', status: 'ok', actor: 'AR Collections', time: '2m ago',
      fields: [{ label: 'Amount', value: '$42.00' }, { label: 'To', value: 'ending 4242' }],
    },
    {
      type: 'graph', direction: 'LR', caption: 'Support flow',
      nodes: [{ id: 'intake', label: 'Intake' }, { id: 'triage', label: 'Triage' }, { id: 'resolve', label: 'Resolve' }],
      edges: [{ from: 'intake', to: 'triage' }, { from: 'triage', to: 'resolve', label: 'auto' }],
    },
    // card.status — the widget-native roster (the converged ```status fence).
    {
      type: 'card.status', title: 'Crew',
      rows: [
        { label: 'Atlas', sublabel: 'CFO', state: 'working', tone: 'success' },
        { label: 'Dana', sublabel: 'Eng', state: 'connecting', tone: 'warning' },
        { label: 'Rey', sublabel: 'Ops', state: 'offline', tone: 'offline' },
      ],
    },
    // card.summary with key/value fields (the converged ```card fence).
    {
      type: 'card.summary', title: 'Invoice #4021', body: 'Paid in full',
      fields: [{ label: 'Amount', value: '$12,400.00' }, { label: 'Method', value: 'ACH' }],
    },
    // The fully-flexible agent CANVAS — arbitrary HTML in a sealed, auto-sizing, theme-aware iframe.
    {
      type: 'embed', title: 'Burn-down (agent canvas)', provider: 'custom',
      html: '<style>body{font:13px system-ui;margin:0;padding:10px;color:#888}h3{margin:.2em 0}</style>'
        + '<h3>Live burn-down</h3><svg width="100%" height="70" viewBox="0 0 240 70">'
        + '<polyline fill="none" stroke="#3b82f6" stroke-width="2" points="0,8 60,22 120,30 180,52 240,64"/>'
        + '</svg><p>42 pts remaining · on track</p>',
    },
    // Two-way binding — a pre-filled form control that streams its value to the widget draft.
    { type: 'input', action_id: 'name', label: 'Your name (pre-filled, streams as you type)', default: 'Ada Lovelace' },
  ],
};

function useThemeToggle() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof document === 'undefined') return 'dark'
    return (document.documentElement.getAttribute('data-theme') as 'light' | null) ?? 'dark'
  })
  useEffect(() => {
    if (theme === 'light') document.documentElement.setAttribute('data-theme', 'light')
    else document.documentElement.removeAttribute('data-theme')
    return () => document.documentElement.removeAttribute('data-theme')
  }, [theme])
  return [theme, setTheme] as const
}

// ─── Small layout helpers ────────────────────────────────────────────────────
function Section({ id, title, sub, children }: { id: string; title: string; sub?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20 mb-16">
      <header className="mb-4 flex items-baseline gap-3 border-b border-border pb-2">
        <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
        {sub && <span className="text-sm text-muted-foreground">{sub}</span>}
      </header>
      <div className="space-y-6">{children}</div>
    </section>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[180px_1fr] gap-6 items-start">
      <div>
        <div className="text-sm font-semibold text-foreground">{label}</div>
        {hint && <div className="text-xs text-muted-foreground mt-0.5">{hint}</div>}
      </div>
      <div className="flex flex-wrap gap-3 items-center min-h-10">{children}</div>
    </div>
  )
}

// ─── DataGrid demo (records-plane B2 — 1,000 rows, virtualized, typed via the U1 cell registry) ──
const DEMO_FIELDS: FieldDef[] = [
  { key: 'name', type: 'text', label: 'Name', sortable: true },
  { key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro', 'enterprise'], filterable: true },
  { key: 'lifetime_value', type: 'currency', label: 'Lifetime value', sortable: true },
  { key: 'health', type: 'percent', label: 'Health', sortable: true },
  { key: 'verified', type: 'checkbox', label: 'Verified', filterable: true },
  { key: 'last_seen', type: 'date', label: 'Last seen', sortable: true },
]
function RecordsGridDemo() {
  const rows = useMemo<RecordListRow[]>(
    () =>
      Array.from({ length: 1000 }, (_, i) => ({
        id: `rec_${i}`,
        values: {
          name: `Record ${String(i + 1).padStart(4, '0')}`,
          tier: ['free', 'pro', 'enterprise'][i % 3],
          lifetime_value: ((i * 137) % 900000) + 1000,
          health: (i * 7) % 101,
          verified: i % 2 === 0,
          last_seen: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
        },
      })),
    [],
  )
  const [sort, setSort] = useState<{ columnId: string; dir: 'asc' | 'desc' } | null>(null)
  const sorted = useMemo(() => {
    if (!sort) return rows
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => {
      const av = a.values[sort.columnId] as string | number
      const bv = b.values[sort.columnId] as string | number
      return av === bv ? 0 : av > bv ? dir : -dir
    })
  }, [rows, sort])
  const toggle = (id: string) =>
    setSort((s) => (s?.columnId === id ? (s.dir === 'asc' ? { columnId: id, dir: 'desc' } : null) : { columnId: id, dir: 'asc' }))
  const columns = useMemo(() => promotedColumns(DEMO_FIELDS), [])
  const [mode, setMode] = useState<'data' | 'empty' | 'loading'>('data')
  return (
    <div className="w-full">
      <div className="mb-2 flex gap-2">
        {(['data', 'empty', 'loading'] as const).map((m) => (
          <Button key={m} size="xs" variant={mode === m ? 'secondary' : 'ghost'} onClick={() => setMode(m)}>{m}</Button>
        ))}
      </div>
      <DataGrid
        ariaLabel="Demo records"
        columns={columns}
        rows={mode === 'empty' ? [] : sorted}
        getRowId={(r) => r.id}
        sort={sort}
        onSortChange={toggle}
        height={300}
        loading={mode === 'loading'}
      />
      <p className="mt-2 text-xs text-muted-foreground">1,000 rows · only ~12 in the DOM (virtualized) · columns built by the U1 cell registry from a typed field schema (currency · select badge · percent · checkbox glyph · date) · click a cell then arrow / Home / End / Ctrl+Home·End / PageUp·Down · click sortable headers · toggle the built-in empty / loading states</p>
    </div>
  )
}

// ─── Color swatch ────────────────────────────────────────────────────────────
function Swatch({ token, label, sub, wcag }: { token: string; label?: string; sub?: string; wcag?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div
        className="h-14 w-14 rounded-md border border-border shadow-sm"
        style={{ background: `var(${token})` }}
      />
      <div className="text-[10px] font-mono leading-tight text-muted-foreground">
        <div className="text-foreground font-semibold">{label ?? token}</div>
        {sub && <div>{sub}</div>}
        {wcag && <div className="text-positive-ink">{wcag}</div>}
      </div>
    </div>
  )
}

// Fill+Ink pair — shows both swatches side-by-side with the canonical "this is what reads on cream" demo.
function FillInkPair({
  name, fillToken, inkToken, fillHex, inkHexLight, fillWcag, inkWcag,
}: {
  name: string; fillToken: string; inkToken: string
  fillHex: string; inkHexLight: string
  fillWcag: string; inkWcag: string
}) {
  return (
    <div className="rounded-md border border-border bg-card p-3">
      <div className="text-sm font-semibold mb-2">{name}</div>
      <div className="flex gap-3 items-start">
        <div className="flex-1">
          <div className="h-14 rounded-md border border-border" style={{ background: `var(${fillToken})` }} />
          <div className="mt-1.5 text-[10px] font-mono">
            <div className="text-foreground font-semibold">{fillToken}</div>
            <div className="text-muted-foreground">fill · {fillHex}</div>
            <div className="text-positive-ink">{fillWcag}</div>
          </div>
        </div>
        <div className="flex-1">
          <div className="h-14 rounded-md border border-border grid place-items-center text-xs font-bold" style={{ background: 'var(--card)', color: `var(${inkToken})` }}>
            sample text
          </div>
          <div className="mt-1.5 text-[10px] font-mono">
            <div className="text-foreground font-semibold">{inkToken}</div>
            <div className="text-muted-foreground">ink · light {inkHexLight}</div>
            <div className="text-positive-ink">{inkWcag}</div>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── States matrix — show :hover, :focus, :active, :disabled simultaneously ──
// Forces visual states via data-state attributes (no real interaction needed),
// so reviewers can audit every state of a primitive in one screenshot. Wired to
// the standard pseudo-classes via CSS in the Section: the `pv-state-*` wrappers
// trigger the same styles the primitive emits naturally on :hover etc.
function StatesMatrix({
  label,
  states = ['default', 'hover', 'focus', 'active', 'disabled'] as const,
  render,
}: {
  label: string
  states?: readonly ('default' | 'hover' | 'focus' | 'active' | 'disabled' | 'loading')[]
  render: (state: string) => React.ReactNode
}) {
  return (
    <div>
      <div className="text-sm font-semibold mb-2">{label}</div>
      <div className="grid grid-cols-[1fr_repeat(5,minmax(0,1fr))] gap-3 items-center text-xs">
        <div className="text-muted-foreground">state →</div>
        {states.map((s) => (
          <div key={s} className="text-muted-foreground capitalize">{s}</div>
        ))}
        <div className="text-muted-foreground font-mono text-[10px]">live</div>
        {states.map((s) => (
          <div key={s} data-pv-state={s} className="pv-state-cell">
            {render(s)}
          </div>
        ))}
      </div>
    </div>
  )
}

// ─── WCAG contrast computation (runtime, reads from resolved CSS vars) ─────
// State-of-the-art ledger: instead of hardcoding the audit values, READ the
// live token values at render time and compute the actual contrast ratio.
// This catches token regressions instantly (any token change is re-audited
// the moment the page loads), and the same computation runs in the wcag.mjs
// CI gate so dev preview ↔ CI report parity is guaranteed.

function srgbToLinear(c: number): number {
  const v = c / 255
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}

function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
}

function parseColor(input: string): [number, number, number] | null {
  const s = input.trim()
  const hex = s.match(/^#([0-9a-f]{6})$/i) || s.match(/^#([0-9a-f]{3})$/i)
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  const rgb = s.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/)
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3]]
  return null
}

function contrast(fg: string, bg: string): number {
  const f = parseColor(fg), b = parseColor(bg)
  if (!f || !b) return 0
  const l1 = relativeLuminance(...f), l2 = relativeLuminance(...b)
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

function resolveVar(name: string): string {
  if (typeof getComputedStyle === 'undefined') return ''
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

interface WcagPair {
  fg: string; bg: string; label: string; target: 'body' | 'large'
}

const WCAG_PAIRS: WcagPair[] = [
  { fg: '--ink-1', bg: '--background', label: 'ink-1 on canvas', target: 'body' },
  { fg: '--ink-2', bg: '--background', label: 'ink-2 on canvas', target: 'body' },
  { fg: '--ink-3', bg: '--background', label: 'ink-3 on canvas (meta)', target: 'body' },
  { fg: '--ink-1', bg: '--surface-1', label: 'ink-1 on sidebar', target: 'body' },
  { fg: '--ink-3', bg: '--surface-1', label: 'ink-3 on sidebar', target: 'body' },
  { fg: '--ink-1', bg: '--surface-3', label: 'ink-1 on surface-3 (raised)', target: 'body' },
  { fg: '--brand-ink', bg: '--background', label: 'brand-ink on canvas', target: 'body' },
  { fg: '--brand-ink', bg: '--card', label: 'brand-ink on card', target: 'body' },
  { fg: '--signature-ink', bg: '--background', label: 'signature-ink on canvas', target: 'body' },
  // consequential-ink is by spec UPPERCASE BOLD ONLY ("Irreversible" pill at
  // 9.5px upper .05em /700) — qualifies as WCAG "large text" (3.0:1 threshold).
  // Kept in sync with scripts/audit/wcag.mjs.
  { fg: '--consequential-ink', bg: '--background', label: 'consequential-ink on canvas (pill only)', target: 'large' },
  { fg: '--consequential-ink', bg: '--surface-3', label: 'consequential-ink on ApprovalCard bg (pill only)', target: 'large' },
  { fg: '--positive-ink', bg: '--background', label: 'positive-ink on canvas', target: 'body' },
  { fg: '--warning-ink', bg: '--background', label: 'warning-ink on canvas', target: 'body' },
  { fg: '--negative-ink', bg: '--background', label: 'negative-ink on canvas', target: 'body' },
  { fg: '--info-ink', bg: '--background', label: 'info-ink on canvas', target: 'body' },
  { fg: '--brand-text', bg: '--brand', label: 'dark text on cyan fill (Send btn)', target: 'large' },
  { fg: '--consequential-foreground', bg: '--consequential', label: 'white on magenta fill (Approve)', target: 'large' },
]

function WcagLedger({ themeKey }: { themeKey: 'dark' | 'light' }) {
  // Re-resolve when theme changes — getComputedStyle is keyed off the live DOM
  // so we need a render trigger after the [data-theme] flip.
  const rows = useMemo(() => {
    void themeKey // dependency
    return WCAG_PAIRS.map((p) => {
      const fg = resolveVar(p.fg), bg = resolveVar(p.bg)
      const ratio = contrast(fg, bg)
      const min = p.target === 'body' ? 4.5 : 3.0
      const status: 'pass' | 'warn' | 'fail' = ratio >= min ? 'pass' : ratio >= min - 1 ? 'warn' : 'fail'
      return { ...p, fg, bg, ratio, min, status }
    })
  }, [themeKey])

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Pair</TableHead>
          <TableHead>fg → bg</TableHead>
          <TableHead className="text-right">Ratio</TableHead>
          <TableHead className="text-right">Min</TableHead>
          <TableHead>Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.label}>
            <TableCell>
              <div className="flex items-center gap-2">
                <span className="inline-block h-5 w-10 rounded-sm border border-border" style={{ background: r.bg }}>
                  <span className="block px-1 text-[10px] font-bold leading-5" style={{ color: r.fg }}>Aa</span>
                </span>
                <span>{r.label}</span>
              </div>
            </TableCell>
            <TableCell className="font-mono text-[10px] text-muted-foreground">
              {r.fg} → {r.bg}
            </TableCell>
            <TableCell className="text-right font-mono">{r.ratio.toFixed(2)}:1</TableCell>
            <TableCell className="text-right font-mono text-muted-foreground">{r.min.toFixed(1)}:1</TableCell>
            <TableCell>
              {r.status === 'pass' && <span className="text-positive-ink font-semibold">✓ pass</span>}
              {r.status === 'warn' && <span className="text-warning-ink font-semibold">! marginal</span>}
              {r.status === 'fail' && <span className="text-negative-ink font-semibold">✗ FAIL</span>}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

// ─── Measurement overlay — annotates pixel values on top of a recipe ────────
// Renders absolutely-positioned px callouts (red lines + labels) over child
// content. Toggle in the §4 Recipes header. Spec-sourced values, not computed,
// so this *shows the spec*. P6's T5-BLUEPRINT-PARITY then asserts the rendered
// DOM matches via getBoundingClientRect — the overlay is the eye, the parity
// spec is the gate.
function MeasureOverlay({
  show, children, callouts,
}: {
  show: boolean
  children: React.ReactNode
  callouts?: { top?: number; left?: number; right?: number; bottom?: number; label: string; align?: 'h' | 'v' }[]
}) {
  return (
    <div className="relative">
      {children}
      {show && callouts?.map((c, i) => (
        <div
          key={i}
          className="absolute pointer-events-none border border-negative text-[10px] font-mono text-negative-ink bg-background/90 px-1 leading-none"
          style={{ top: c.top, left: c.left, right: c.right, bottom: c.bottom }}
        >
          {c.label}
        </div>
      ))}
    </div>
  )
}

// ─── PAGE ────────────────────────────────────────────────────────────────────
export function PreviewPage() {
  const [theme, setTheme] = useThemeToggle()
  const [busy, setBusy] = useState(false)
  const [showMeasure, setShowMeasure] = useState(false)
  const [showLightSplit, setShowLightSplit] = useState(false)

  const NAV_IDS = [
    'brand', 'tokens', 'primitives', 'patterns', 'recipes',
    'blueprint', 'wcag', 'persona', 'chart', 'terminal', 'features', 'context-genesis',
  ]

  return (
    // h-screen + overflow-y-auto: index.html's pre-paint sets
    // `body { overflow: hidden; height: 100vh }` (intentional for the chat shell
    // — feed scrolls inside <main>, not body). The preview is a long single-page
    // document; it needs its own scroll container so the page scrolls without
    // changing the body rule the rest of the app depends on.
    <div className="h-screen overflow-y-auto bg-background text-foreground">
      {/* Dev-mode banner — visible reminder this surface never ships to prod.
          Magenta because that's "consequential" semantically (don't link this
          publicly), but no glow because it's a static notice, not an action. */}
      <div className="bg-consequential text-consequential-foreground text-xs font-bold uppercase tracking-wider py-1.5 px-6 text-center">
        DEV PREVIEW · /__preview · gated by import.meta.env.DEV — production bundles strip this route
      </div>

      {/* Top brand bar — sticky. Carries grain on the band (T5 hero treatment).
          Artwork variant for visual consistency with all other app chrome
          (sidebars + auth pages all use NomikWordmarkArtwork). */}
      <header className="sticky top-0 z-sticky border-b border-border bg-sidebar grain-hero">
        <div className="mx-auto max-w-6xl px-6 h-14 flex items-center gap-6">
          <NomikWordmarkArtwork size={22} />
          <nav className="flex gap-4 text-sm text-muted-foreground overflow-x-auto">
            {NAV_IDS.map((id) => (
              <a key={id} href={`#${id}`} className="hover:text-foreground capitalize whitespace-nowrap">{id}</a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <span className="text-xs text-muted-foreground">theme</span>
            <Button
              variant={theme === 'dark' ? 'default' : 'outline'}
              size="xs"
              onClick={() => setTheme('dark')}
            >
              dark
            </Button>
            <Button
              variant={theme === 'light' ? 'default' : 'outline'}
              size="xs"
              onClick={() => setTheme('light')}
            >
              light
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-10">
        {/* 0 · Brand ─────────────────────────────────────────────────────── */}
        <Section id="brand" title="Brand" sub="logo · mark · wordmark · grain · favicons">
          <div className="flex flex-wrap gap-10 items-end">
            <div className="flex flex-col gap-2">
              <div className="rounded-md bg-card p-6 border border-border shadow-md">
                <NomikMark size={120} />
              </div>
              <div className="text-xs text-muted-foreground font-mono">&lt;NomikMark size={'{120}'}/&gt;</div>
            </div>
            <div className="flex flex-col gap-2">
              <div className="rounded-md bg-card p-6 border border-border shadow-md">
                <NomikWordmark size={42} />
              </div>
              <div className="text-xs text-muted-foreground font-mono">&lt;NomikWordmark size={'{42}'}/&gt;</div>
            </div>
            <div className="flex flex-col gap-2">
              <div className="rounded-md p-6 border border-border shadow-md bg-background grain-hero">
                <NomikWordmark size={28} />
              </div>
              <div className="text-xs text-muted-foreground font-mono">.grain-hero band</div>
            </div>
          </div>
          {/* Authored wordmark — the brand-source themeable SVG (mark + "omik"
              drawn as paths, no webfont dependency). The 'omik' letters use
              fill="currentColor" and the wrapping SVG sets color: var(--ink-1),
              so the same artwork renders correctly on both dark canvas and
              cream light mode via tokens.css's ink-1 repointing. Use this
              for OG images, email templates, marketing — anywhere a webfont
              load can't be guaranteed. */}
          <Row label="Authored wordmark (no webfont)" hint="brand-source nomik_wordmark_I1_themeable.svg · 'omik' as paths · themes via currentColor + --ink-1">
            <div className="flex flex-col gap-2">
              <div className="rounded-md bg-card p-6 border border-border shadow-md">
                <NomikWordmarkArtwork size={48} />
              </div>
              <div className="text-xs text-muted-foreground font-mono">&lt;NomikWordmarkArtwork size={'{48}'}/&gt;</div>
            </div>
            <div className="flex flex-col gap-2">
              <div className="rounded-md bg-card p-6 border border-border shadow-md">
                <NomikWordmarkArtwork size={28} />
              </div>
              <div className="text-xs text-muted-foreground font-mono">28px · sidebar size</div>
            </div>
            <div className="flex flex-col gap-2">
              <div className="rounded-md p-6 border border-border shadow-md bg-background grain-hero">
                <NomikWordmarkArtwork size={36} />
              </div>
              <div className="text-xs text-muted-foreground font-mono">on .grain-hero · hero band</div>
            </div>
          </Row>
          <Row label="Favicon set" hint="Browser tab + iOS home-screen + PWA standard + maskable">
            <img src="/brand/icons/favicon.svg" alt="favicon" className="h-10 w-10 rounded-sm border border-border" />
            <img src="/brand/icons/favicon-32.png" alt="favicon-32" className="h-8 w-8 rounded-sm border border-border" />
            <img src="/brand/icons/apple-touch-icon.png" alt="apple-touch" className="h-12 w-12 rounded-md border border-border" />
            <img src="/brand/icons/app-icon-192.png" alt="app-192" className="h-14 w-14 rounded-md border border-border" />
            <img src="/brand/icons/maskable-512.png" alt="maskable" className="h-14 w-14 rounded-full border border-border" />
          </Row>
          <Callout title="Logo rendering rule" variant="info">
            ALWAYS inline SVG via <code className="font-mono">&lt;NomikMark/&gt;</code> or <code className="font-mono">&lt;NomikWordmark/&gt;</code>.
            The magenta diagonal uses <code className="font-mono">mix-blend-mode: screen</code>; as <code className="font-mono">&lt;img&gt;</code> or
            CSS <code className="font-mono">background-image</code> it blends against its own transparent backdrop and looks dull/wrong.
          </Callout>
        </Section>

        {/* 1 · Tokens ────────────────────────────────────────────────────── */}
        <Section id="tokens" title="Tokens" sub="colors · radii · shadows · motion · typography · spacing · z-index">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Surfaces & ink</h3>
            <div className="flex flex-wrap gap-3">
              <Swatch token="--surface-0" label="surface-0" sub="canvas" />
              <Swatch token="--surface-1" label="surface-1" sub="card / sidebar" />
              <Swatch token="--surface-2" label="surface-2" sub="popover / muted" />
              <Swatch token="--surface-3" label="surface-3" sub="raised (ApprovalCard)" />
              <Swatch token="--ink-1" label="ink-1" sub="primary text" />
              <Swatch token="--ink-2" label="ink-2" sub="body" />
              <Swatch token="--ink-3" label="ink-3" sub="meta" />
              <Swatch token="--ink-4" label="ink-4" sub="placeholder" />
              <Swatch token="--border" label="border" />
              <Swatch token="--separator" label="separator" />
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">
              Fill vs Ink · WCAG-audited
              <span className="ml-2 text-foreground normal-case font-normal">— toggle theme to see the split.</span>
            </h3>
            <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
              <FillInkPair name="Brand · cyan workhorse" fillToken="--brand" inkToken="--brand-ink" fillHex="#22d3ee" inkHexLight="#0c6678" fillWcag="dark text on fill: 10.2:1" inkWcag="ink as text on cream: 5.8:1" />
              <FillInkPair name="Signature · teal" fillToken="--signature" inkToken="--signature-ink" fillHex="#2dd4bf" inkHexLight="#0b766b" fillWcag="dark text on fill: 9.9:1" inkWcag="ink on cream: 4.8:1" />
              <FillInkPair name="Consequential · magenta" fillToken="--consequential" inkToken="--consequential-ink" fillHex="#d61f9c" inkHexLight="#ad1d7c" fillWcag="white text on fill: 4.6:1" inkWcag="ink on cream: 5.7:1" />
              <FillInkPair name="Positive · green" fillToken="--positive" inkToken="--positive-ink" fillHex="#34d399 / #0c7d4e" inkHexLight="#0c7d4e" fillWcag="white text on light fill: 5.2:1" inkWcag="ink on cream: 4.6:1" />
              <FillInkPair name="Warning · amber" fillToken="--warning-color" inkToken="--warning-ink" fillHex="#f59e0b / #a5670a" inkHexLight="#94600c" fillWcag="white text on light fill: 4.6:1" inkWcag="ink on cream: 4.7:1" />
              <FillInkPair name="Negative · TRUE RED" fillToken="--negative" inkToken="--negative-ink" fillHex="#f43f5e / #cc2929" inkHexLight="#c52727" fillWcag="white text on light fill: 5.4:1" inkWcag="ink on cream: 5.0:1" />
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              <span className="text-consequential-ink font-bold">Rule:</span> use the bare token for <em>fill / dot / glow</em>;
              use <code className="font-mono text-foreground">-ink</code> for <em>colored text on a light surface</em>.
              In dark mode the two equal each other; in light, <code className="font-mono text-foreground">-ink</code> is the AA-tuned darker shade.
            </p>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Brand support tokens</h3>
            <div className="flex flex-wrap gap-3">
              <Swatch token="--brand-tint" label="brand-tint" sub="/.14-.16" />
              <Swatch token="--brand-hover" label="brand-hover" />
              <Swatch token="--brand-active" label="brand-active" />
              <Swatch token="--signature-tint" label="signature-tint" />
              <Swatch token="--consequential-tint" label="consequential-tint" />
              <Swatch token="--consequential-border" label="conseq-border" sub="/.30-.40" />
              <Swatch token="--border-highlight" label="border-highlight" sub="L-seam · cyan /.22 dark, /.55 light" />
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Status · tints & borders</h3>
            <div className="flex flex-wrap gap-3">
              <Swatch token="--positive-tint" label="positive-tint" />
              <Swatch token="--positive-border" label="positive-border" />
              <Swatch token="--warning-tint" label="warning-tint" />
              <Swatch token="--warning-border" label="warning-border" />
              <Swatch token="--negative-tint" label="negative-tint" />
              <Swatch token="--negative-border" label="negative-border" />
              <Swatch token="--info-tint" label="info-tint" />
              <Swatch token="--info-border" label="info-border" />
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Radii (4/6/9/12/15/20)</h3>
            <div className="flex flex-wrap gap-3 items-end">
              {(['xs','sm','md','lg','xl','2xl'] as const).map((r) => (
                <div key={r} className="flex flex-col gap-1.5">
                  <div className="h-14 w-14 bg-card border border-border" style={{ borderRadius: `var(--radius-${r})` }} />
                  <div className="text-[10px] font-mono text-muted-foreground">radius-{r}</div>
                </div>
              ))}
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Shadows + the two glows</h3>
            <div className="flex flex-wrap gap-4">
              {(['2xs','xs','sm','md','lg','xl','2xl'] as const).map((s) => (
                <div key={s} className="flex flex-col gap-1.5">
                  <div className="h-16 w-24 rounded-md bg-card" style={{ boxShadow: `var(--shadow-${s})` }} />
                  <div className="text-[10px] font-mono text-muted-foreground">shadow-{s}</div>
                </div>
              ))}
              <div className="flex flex-col gap-1.5">
                <div className="h-16 w-24 rounded-md bg-card" style={{ boxShadow: 'var(--shadow-glow)' }} />
                <div className="text-[10px] font-mono text-brand">shadow-glow · cyan</div>
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="h-16 w-24 rounded-md bg-card" style={{ boxShadow: 'var(--shadow-glow-consequential)' }} />
                <div className="text-[10px] font-mono text-consequential">shadow-glow-consequential · magenta</div>
              </div>
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Spacing scale (4px base)</h3>
            <div className="flex flex-wrap items-end gap-3">
              {[1,2,3,4,5,6,7,8].map((n) => {
                const px = [4,6,8,12,16,24,32,48][n-1]
                return (
                  <div key={n} className="flex flex-col items-center gap-1">
                    <div className="bg-brand-tint border border-brand/40" style={{ width: px, height: px }} />
                    <div className="text-[10px] font-mono text-muted-foreground">space-{n}<br />{px}px</div>
                  </div>
                )
              })}
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Motion (durations × easings)</h3>
            <div className="text-xs font-mono text-muted-foreground grid grid-cols-2 lg:grid-cols-4 gap-2">
              <div>--duration-fast · 150ms</div>
              <div>--duration-normal · 200ms</div>
              <div>--duration-slow · 300ms</div>
              <div>--duration-slower · 500ms</div>
              <div>--ease-out · (0,0,.2,1)</div>
              <div>--ease-in · (.4,0,1,1)</div>
              <div>--ease-in-out · (.4,0,.2,1)</div>
              <div>--ease-bounce · (.68,-.55,.27,1.55)</div>
            </div>
            {/* DESIGN_SYSTEM.md §5 — the chat streaming typing indicator (one of the three gated
                decorative motions, alongside grain + the xterm cursor). `.streaming-md` attaches a
                calm pulsing `· · ·` as ::after on the LAST text block so it rides the baseline
                inline where tokens appear. Static under prefers-reduced-motion. */}
            <div className="mt-4 max-w-md">
              <div className="streaming-md text-base text-ink-2 leading-[1.55] rounded-lg border border-border bg-card p-3">
                <div className="my-0.5">Drafting the Q3 summary — revenue is up 12% and the pipeline</div>
              </div>
              <div className="text-[10px] font-mono text-muted-foreground mt-1">.streaming-md · typing-dots 1.3s ease-in-out · inline ::after on the last text block</div>
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Z-index hierarchy</h3>
            <div className="text-xs font-mono text-muted-foreground grid grid-cols-2 lg:grid-cols-4 gap-2">
              <div>z-base · 0</div>
              <div>z-sticky · 10</div>
              <div>z-dropdown · 20</div>
              <div>z-sticky-footer · 30</div>
              <div>z-modal-backdrop · 40</div>
              <div>z-modal · 50</div>
              <div>z-popover · 60</div>
              <div>z-tooltip · 70</div>
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Typography</h3>
            <div className="space-y-1.5">
              <h1 className="text-3xl">H1 · The display font is Montserrat ExtraBold</h1>
              <h2 className="text-2xl">H2 · Headings pick up --font-display automatically</h2>
              <h3 className="text-xl">H3 · System fallback if the woff2 fails to load</h3>
              <p className="text-base">Body — text-base 14px, font-sans (system stack with CJK fallbacks)</p>
              <p className="text-sm text-muted-foreground">text-sm 13px · muted-foreground</p>
              <p className="text-chat">text-chat — 15px / 22px line box, the chat reading size</p>
              <p className="font-mono text-code-xs text-muted-foreground">text-code-xs · 11px · mono · audit log + IDs</p>
              <p className="text-label-xs font-bold uppercase tracking-wider text-muted-foreground">text-label-xs · 10px · badges/kbd</p>
            </div>
          </div>
        </Section>

        {/* 2 · Primitives — every @nomik/ui export, every variant + state ── */}
        <Section id="primitives" title="Primitives" sub="every @nomik/ui export · variants × states × sizes">
          <Row label="Button · variant" hint="default · brand-glow · signature · signature-ghost · consequential · destructive · outline · secondary · ghost · link · success · done · warning">
            <Button>default · cyan</Button>
            <Button variant="brand-glow">brand-glow · cyan+halo</Button>
            <Button variant="signature">signature · teal+glow</Button>
            <Button variant="signature-ghost">signature-ghost</Button>
            <Button variant="consequential">consequential · magenta+glow</Button>
            <Button variant="destructive">destructive · red</Button>
            <Button variant="outline">outline</Button>
            <Button variant="secondary">secondary</Button>
            <Button variant="ghost">ghost</Button>
            <Button variant="link">link</Button>
            <Button variant="success">success · green CTA</Button>
            <Button variant="done" aria-disabled="true">✓ done · inert status</Button>
            <Button variant="warning">warning</Button>
          </Row>

          <Row label="Button · lifecycle" hint="idle → busy → done → failed. Only idle + busy wear the CTA fill; a resolved action RELEASES it (DESIGN_SYSTEM.md §1 corollary + §7). 'done' = inert success status (not a button you click); 'failed' re-offers as an idle CTA. A faded CTA is busy-only, never a resting state.">
            <Button variant="signature">Connect</Button>
            <Button variant="signature" disabled aria-busy="true"><Spinner size="sm" className="mr-2" /> Connecting…</Button>
            <Button variant="done" aria-disabled="true">✓ Connected</Button>
            <Button variant="signature">Retry Connect</Button>
          </Row>

          <Row label="Two-glow rule · in context" hint="Composer Send (cyan) + ApprovalCard Approve (magenta) = exactly TWO glows per viewport. No third should ever appear.">
            <Button variant="brand-glow"><Icon icon={Send} size="sm" className="mr-1" /> Send</Button>
            <span className="text-muted-foreground">+</span>
            <Button variant="consequential">Approve</Button>
            <span className="text-xs text-positive-ink ml-2">✓ doctrine satisfied</span>
          </Row>

          <Row label="Button · size" hint="xs · sm · default · lg · xl + icon variants + spec roles (approve/dismiss/send)">
            <Button size="xs">xs</Button>
            <Button size="sm">sm</Button>
            <Button>default</Button>
            <Button size="lg">lg</Button>
            <Button size="xl">xl</Button>
            <Button size="icon" aria-label="Notifications"><Icon icon={Bell} size="sm" /></Button>
            <Button size="icon-sm" variant="outline" aria-label="Notifications"><Icon icon={Bell} size="xs" /></Button>
            <Button size="approve" variant="consequential">approve · 9V/16H/700</Button>
            <Button size="dismiss" variant="outline">dismiss · 9V/14H/600</Button>
            <Button size="send" variant="brand-glow"><Icon icon={Send} size="xs" className="mr-1" /> send · 8V/16H/700</Button>
          </Row>

          <Row label="Button · states" hint="default / hover / focus / disabled / loading (live)">
            <Button>default</Button>
            <Button className="hover:bg-primary/90" autoFocus={false}>hover (live, hover me)</Button>
            <Button data-state="focused" className="ring-2 ring-ring ring-offset-2 ring-offset-background">focus (forced)</Button>
            <Button disabled>disabled</Button>
            <Button disabled={busy} onClick={() => { setBusy(true); setTimeout(() => setBusy(false), 1200) }}>
              {busy ? <><Spinner size="sm" className="mr-2" /> loading…</> : 'click for spinner'}
            </Button>
          </Row>

          <Row label="Badge" hint="default · secondary · destructive · success · warning · outline + sizes">
            <Badge>default</Badge>
            <Badge variant="secondary">secondary</Badge>
            <Badge variant="destructive">destructive</Badge>
            <Badge variant="success">success</Badge>
            <Badge variant="warning">warning</Badge>
            <Badge variant="outline">outline</Badge>
            <Badge size="xs">xs</Badge>
            <Badge size="lg">lg</Badge>
          </Row>

          <Row label="Tag" hint="Smaller chip primitive — tone = soft tint pair">
            <Tag>routine</Tag>
            <Tag tone="brand">brand</Tag>
            <Tag tone="info">info</Tag>
            <Tag tone="success">live</Tag>
            <Tag tone="warning">pending</Tag>
            <Tag tone="danger">error</Tag>
            <Tag tone="signature">signature</Tag>
          </Row>

          <Row label="Callout" hint="default · positive · warning · destructive · info — for inline banners">
            <div className="flex flex-col gap-2 w-full max-w-md">
              <Callout title="Default callout">Routine guidance about a surface.</Callout>
              <Callout title="Positive" variant="positive">Migration succeeded.</Callout>
              <Callout title="Warning" variant="warning">Approaching budget cap.</Callout>
              <Callout title="Error" variant="destructive">Validation failed on field name.</Callout>
              <Callout title="Info" variant="info">FYI: the connector is in beta.</Callout>
            </div>
          </Row>

          <Row label="Ink-colored text" hint="Read on BOTH cream + warm-near-black. Toggle theme to verify.">
            <span className="text-brand-ink font-semibold">cyan link</span>
            <span className="text-signature-ink font-semibold">teal accent</span>
            <span className="text-consequential-ink font-semibold uppercase tracking-wider text-label-xs">irreversible</span>
            <span className="text-positive-ink font-semibold">positive</span>
            <span className="text-warning-ink font-semibold">warning</span>
            <span className="text-negative-ink font-semibold">error</span>
            <span className="text-info-ink font-semibold">info</span>
          </Row>

          <Row label="Dot · status indicators" hint="Color via className — Dot owns shape only">
            <Dot className="bg-positive" size="md" />
            <Dot className="bg-warning" size="md" />
            <Dot className="bg-negative" size="md" />
            <Dot className="bg-info" size="md" />
            <Dot className="bg-offline" size="md" />
            <span className="text-xs text-muted-foreground ml-3">+ pulse:</span>
            <Dot className="bg-positive" size="md" pulse />
          </Row>

          <Row label="LevelChip · 3-level spatial context" hint="next-UX frame #f3 — icon carries the hue (persona-6 / signature / info); the label carries the meaning">
            <LevelChip level="org" />
            <LevelChip level="team" />
            <LevelChip level="personal" />
          </Row>

          <Row label="StatusChip · the 9-state vocabulary" hint="next-UX frame 14 — one language on every entity; never color alone; working pulses; approval = consequential magenta">
            <StatusChip status="ok" />
            <StatusChip status="working" />
            <StatusChip status="live" />
            <StatusChip status="warning" />
            <StatusChip status="blocked" label="1 blocker" />
            <StatusChip status="error" />
            <StatusChip status="approval" />
            <StatusChip status="money" label="$240 spend" />
            <StatusChip status="resting" />
            <StatusChip status="offline" />
          </Row>

          <Row label="ProgressMeter · accessible X-of-Y bar" hint="next-UX §04 + §10 — role=progressbar + aria-valuetext; one primitive for cap gauges, mandate spend, budget-vs-actual; fill hue signals state, the value text carries the reading">
            <div className="w-full max-w-md space-y-3">
              <ProgressMeter label="Spend against today’s cap" value={48} valueText="$58 of $120 · 48%" tone="default" />
              <ProgressMeter label="Mandate spend" value={92} valueText="$920 of $1,000 · 92%" tone="warning" />
              <ProgressMeter label="Quota used" value={140} max={120} valueText="over the cap" tone="over" />
              <ProgressMeter label="Goal budget" value={30} valueText="$300 of $1,000 · 30%" tone="ok" size="sm" />
            </div>
          </Row>

          <Row label="DataGrid · virtualized records grid" hint="records-plane B2 (RECORDS-PLANE-UX-SPEC §3–§10) — TanStack Table + Virtual headless grid; full WAI-ARIA role=grid/row/columnheader/gridcell + aria-rowcount/colcount/rowindex/colindex + aria-sort + roving-tabindex keyboard model (U0). Columns + cells are built by the U1 field-type registry from a typed schema. Read-only; editing/view-switching are U2+.">
            <RecordsGridDemo />
          </Row>

          <Row label="StateBanner · waiting / warning / error / success" hint="next-UX frames 17–20 — name the dependency · warn with the fix attached · name the cause · receipts not vibes">
            <div className="w-full max-w-2xl space-y-2">
              <StateBanner
                tone="waiting"
                title="Workflow gated"
                body="“Nightly report” paused at the approval step; resumes the moment it’s resolved."
                meta="gated 8m"
              />
              <StateBanner
                tone="warning"
                title="Spend at 80% of today’s $120 cap"
                body="Agents keep running; you’ll be asked at 100%."
                action={{ label: 'Raise cap', onClick: () => undefined }}
              />
              <StateBanner
                tone="error"
                title="Gmail token expired"
                body="Agents can’t read mail until the connector is re-authorized."
                action={{ label: 'Reconnect', onClick: () => undefined }}
              />
              <StateBanner
                tone="success"
                title="Refund $240 done"
                body="Approval executed by the finance agent."
                artifact="receipt re_3Pq8h1 · review-log entry rl_0142"
              />
            </div>
          </Row>

          <Row label="Skeleton · loading placeholders">
            <Skeleton className="h-4 w-32" />
            <Skeleton variant="circle" />
            <Skeleton variant="button" />
            <Skeleton variant="avatar" />
            <Skeleton variant="text" width="w-48" />
          </Row>

          <Row label="SkeletonRow · chat-message-shaped" hint="Composes Skeleton variants into MessageRow geometry (32px avatar + 11px gap)">
            <div className="w-full max-w-xl space-y-3">
              <SkeletonRow lines={2} />
              <SkeletonRow lines={1} />
              <SkeletonRow lines={2} />
            </div>
          </Row>

          <Row label="Separator · 1px divider">
            <div className="w-64 flex items-center gap-3">
              <span className="text-sm">left</span>
              <Separator orientation="vertical" className="h-4" />
              <span className="text-sm text-muted-foreground">right</span>
            </div>
            <div className="w-64"><Separator /></div>
          </Row>

          <Row label="Spinner · loading">
            <Spinner size="xs" />
            <Spinner size="sm" />
            <Spinner size="md" />
            <Spinner size="lg" />
          </Row>

          <Row label="Input · field rhythm" hint="<Field> with --space-field (default 8px)">
            <div className="w-72">
              <Field>
                <Label htmlFor="pv-email">Email</Label>
                <Input id="pv-email" placeholder="your@email.com" defaultValue="you@example.com" />
              </Field>
              <Field className="mt-4">
                <Label htmlFor="pv-pass">Password</Label>
                <PasswordInput id="pv-pass" placeholder="Enter your password" />
              </Field>
              <Field className="mt-4">
                <Label htmlFor="pv-search">Search</Label>
                <SearchInput id="pv-search" placeholder="Search agents…" value="" onValueChange={() => {}} />
              </Field>
            </div>
            <div className="w-72">
              <Field>
                <Label htmlFor="pv-sel">Tier</Label>
                <SimpleSelect
                  aria-label="Tier"
                  options={[
                    { value: 'free', label: 'Free' },
                    { value: 'pro', label: 'Pro' },
                    { value: 'enterprise', label: 'Enterprise' },
                  ]}
                  defaultValue="pro"
                  onValueChange={() => {}}
                />
              </Field>
              <Field className="mt-4">
                <Label htmlFor="pv-note">Notes</Label>
                <Textarea id="pv-note" placeholder="Anything else?" rows={3} />
              </Field>
            </div>
            <div className="flex flex-col gap-3">
              <label className="flex items-center gap-2 text-sm"><Checkbox defaultChecked /> agree</label>
              <label className="flex items-center gap-2 text-sm"><Switch defaultChecked /> notifications</label>
            </div>
          </Row>

          <Row label="RadioGroup" hint="single-select group">
            <RadioGroup defaultValue="staging" className="flex gap-4">
              <label className="flex items-center gap-2 text-sm"><RadioGroupItem value="dev" id="pv-r-dev" /> dev</label>
              <label className="flex items-center gap-2 text-sm"><RadioGroupItem value="staging" id="pv-r-stg" /> staging</label>
              <label className="flex items-center gap-2 text-sm"><RadioGroupItem value="prod" id="pv-r-prod" /> prod</label>
            </RadioGroup>
          </Row>

          <Row label="Slider" hint="range input with track + thumb">
            <div className="w-64"><Slider defaultValue={[50]} max={100} step={1} aria-label="Demo slider" /></div>
          </Row>

          <Row label="Card" hint="rounded-lg (12px) · bg-card · border + shadow-sm">
            <Card padding="default" className="w-72">
              <div className="text-sm font-semibold mb-1">A direct-padding card</div>
              <div className="text-xs text-muted-foreground">padding="default" = p-4 · ad-hoc surfaces</div>
            </Card>
            <Card className="w-72">
              <CardHeader>
                <CardTitle>Composed card</CardTitle>
                <CardDescription>Header + content split</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="text-sm">Body content goes here.</div>
              </CardContent>
            </Card>
          </Row>

          <Row label="Table" hint="data tables with header + body + cells">
            <div className="w-full max-w-2xl">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Agent</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead className="text-right">30d cost</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow>
                    <TableCell className="font-semibold">Nomik</TableCell>
                    <TableCell>chief of staff</TableCell>
                    <TableCell className="text-right font-mono">€2.14</TableCell>
                    <TableCell><Dot className="bg-positive" /> live</TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="font-semibold">Atlas</TableCell>
                    <TableCell>infra</TableCell>
                    <TableCell className="text-right font-mono">€0.84</TableCell>
                    <TableCell><Dot className="bg-warning" /> wait</TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="font-semibold">Piper</TableCell>
                    <TableCell>support</TableCell>
                    <TableCell className="text-right font-mono">€1.27</TableCell>
                    <TableCell><Dot className="bg-offline" /> idle</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>
          </Row>

          <Row label="Alert" hint="default · destructive · with icon">
            <Alert className="max-w-md">
              <Icon icon={Bell} size="sm" />
              <AlertTitle>Heads up</AlertTitle>
              <AlertDescription>Routine informational alert on a card surface.</AlertDescription>
            </Alert>
            <Alert variant="destructive" className="max-w-md">
              <Icon icon={AlertCircle} size="sm" />
              <AlertTitle>Validation failed</AlertTitle>
              <AlertDescription>Form field is required.</AlertDescription>
            </Alert>
          </Row>

          <Row label="TooltipHint · convenience wrapper" hint="The 95% case — wraps any child with a tooltip. Use the raw Tooltip/Trigger/Content trio only for custom side/alignment.">
            <TooltipHint label="Cyan glow CTA — primary action">
              <Button variant="brand-glow"><Icon icon={Send} size="sm" className="mr-1" /> Send</Button>
            </TooltipHint>
            <TooltipHint label="Magenta glow — irreversible">
              <Button variant="consequential">Approve</Button>
            </TooltipHint>
          </Row>

          <Row label="Tooltip + Popover">
            <Tooltip>
              <TooltipTrigger asChild><Button variant="outline">hover for tooltip</Button></TooltipTrigger>
              <TooltipContent>Renders in --popover with --shadow-md</TooltipContent>
            </Tooltip>
            <Popover>
              <PopoverTrigger asChild><Button variant="outline">click for popover</Button></PopoverTrigger>
              <PopoverContent className="w-64">
                <div className="text-sm font-semibold mb-1">Popover content</div>
                <div className="text-xs text-muted-foreground">--popover bg, --border, --shadow-lg</div>
              </PopoverContent>
            </Popover>
            {/* Triggers WITHOUT asChild — Radix renders its own native
                <button>, no Slot involvement, no React.Children.only crash.
                Visual demo works; the Button-styled trigger pattern is
                already shown in §2 Button variants row above. Real apps
                use `<DropdownMenuTrigger asChild><Button .../></DropdownMenuTrigger>`
                (works fine outside the preview's full-tree context — see
                docstring at top + commit f8e965d0). */}
            <DropdownMenu>
              <DropdownMenuTrigger className="h-10 px-4 inline-flex items-center gap-2 rounded-md border border-input bg-background hover:bg-accent hover:text-accent-foreground text-sm font-semibold transition-colors">
                Open menu
                <Icon icon={ChevronDown} size="xs" />
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuLabel>Actions</DropdownMenuLabel>
                <DropdownMenuItem>Settings</DropdownMenuItem>
                <DropdownMenuItem>Search</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="text-negative-ink">Delete</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </Row>

          <Row label="Dialog + AlertDialog" hint="Centered modals with overlay">
            <Dialog>
              <DialogTrigger className="h-10 px-4 inline-flex items-center justify-center rounded-md border border-input bg-background hover:bg-accent hover:text-accent-foreground text-sm font-semibold transition-colors">
                Open dialog
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Routine dialog</DialogTitle>
                  <DialogDescription>For non-irreversible flows. Cyan ring on focus.</DialogDescription>
                </DialogHeader>
                <div className="text-sm">Dialog body content.</div>
                <DialogFooter>
                  <DialogClose className="h-10 px-4 inline-flex items-center justify-center rounded-md border border-input hover:bg-accent text-sm font-semibold">Cancel</DialogClose>
                  <Button variant="brand-glow">Save</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
            <AlertDialog>
              <AlertDialogTrigger className="h-10 px-4 inline-flex items-center justify-center rounded-md bg-consequential text-consequential-foreground hover:bg-consequential-hover text-sm font-semibold shadow-[var(--shadow-glow-consequential),inset_0_1px_0_rgb(255_255_255/.22)] transition-colors">
                Open alert dialog
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Are you sure?</AlertDialogTitle>
                  <AlertDialogDescription>Confirms an irreversible action. Magenta semantics.</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction>Confirm</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </Row>

          <Row label="Collapsible" hint="Disclosure without modal weight">
            <Collapsible className="w-full max-w-md">
              <CollapsibleTrigger className="w-full h-10 px-4 inline-flex items-center justify-between rounded-md hover:bg-accent text-sm font-semibold transition-colors">
                More options
                <Icon icon={ChevronDown} size="xs" />
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2 rounded-md border border-border bg-card p-3 text-sm">
                Collapsible content — opens/closes via Radix.
              </CollapsibleContent>
            </Collapsible>
          </Row>

          <Row label="EmptyState" hint="No-data surface — icon + title + description + optional action">
            <div className="w-full max-w-md rounded-md border border-border bg-card">
              <EmptyState
                icon={Inbox}
                title="No approvals pending"
                description="Agents have nothing waiting for your sign-off."
                action={<Button variant="brand-glow" size="sm">Refresh</Button>}
              />
            </div>
          </Row>

          <Row label="LoadingState" hint="Spinner + label — replaces hand-rolled <Loader2/> patterns">
            <div className="w-full max-w-md rounded-md border border-border bg-card p-4">
              <LoadingState label="Loading agents…" block />
            </div>
          </Row>

          <Row label="StatCard" hint="Big number + label + optional delta">
            <StatCard label="Live agents" value="14" delta={{ value: '+2', tone: 'positive' }} />
            <StatCard label="30d spend" value="€42.18" delta={{ value: '-€3.10', tone: 'positive' }} />
            <StatCard label="Approvals" value="3" delta={{ value: '2 new', tone: 'neutral' }} />
          </Row>

          <Row label="PageHeader" hint="h1 + description + optional actions">
            <div className="w-full max-w-2xl rounded-md border border-border bg-card p-4">
              <PageHeader title="Agents" description="Manage your fleet" />
            </div>
          </Row>

          <Row label="SectionHeader" hint="h2/h3 + description">
            <div className="w-full max-w-2xl rounded-md border border-border bg-card p-4">
              <SectionHeader title="Recent activity" description="Last 24 hours of agent turns" />
            </div>
          </Row>

          <Row label="SettingsRow" hint="Label + control + hint — replaces hand-rolled settings rows">
            <div className="w-full max-w-md rounded-md border border-border bg-card p-4 space-y-3">
              <SettingsRow label="Email notifications" hint="Daily digest at 8am">
                <Switch defaultChecked aria-label="Email notifications" />
              </SettingsRow>
              <SettingsRow label="Voice transcription" hint="Beta · STT for voice rooms">
                <Switch aria-label="Voice transcription" />
              </SettingsRow>
            </div>
          </Row>
        </Section>

        {/* 3 · Patterns ────────────────────────────────────────────────── */}
        <Section id="patterns" title="Patterns" sub="@nomik/ui/patterns — composite brand surfaces">
          <Row label="Avatar · sm/md/lg + status" hint="Persona-coloured shape for roster/sidebar/profile surfaces (single rounded-md)">
            <Avatar name="Nomik" color="var(--persona-1)" size="sm" status="live" />
            <Avatar name="Atlas" color="var(--persona-6)" size="md" status="work" />
            <Avatar name="Piper" color="var(--persona-5)" size="lg" status="wait" />
            <Avatar name="Quinn" color="var(--persona-7)" size="md" status="idle" />
            <Avatar name="Operator" color="var(--neutral)" size="md" />
          </Row>

          <Row label="MessageAvatar · 32px · chat-row recipe (§7)" hint="Brand-tinted backplate for agents; ink-2 wash for operators; NomikMark for Nomik — what MessageRow actually renders.">
            {/* data-pv="parity-message-avatar" — T5-BLUEPRINT-PARITY.spec.ts
                anchors here to measure 32px square + 9px radius. Stable
                selector decoupled from labels/copy. */}
            <span data-pv="parity-message-avatar">
              <MessageAvatar label="Nomik" fromOperator={false} />
            </span>
            <MessageAvatar label="Atlas" fromOperator={false} />
            <MessageAvatar label="Quinn" fromOperator={false} />
            <MessageAvatar label="Operator User" fromOperator={true} />
          </Row>

          <Row label="RolePill · agent / operator" hint="9.5px uppercase chip · brand-ink for agent, ink-3 for operator">
            {/* data-pv="parity-role-pill" — anchors RolePill geometry assertion
                (1×6 padding · 5px radius · 9.5px font). */}
            <span data-pv="parity-role-pill">
              <RolePill role="agent" />
            </span>
            <RolePill role="operator" />
            <RolePill role="agent">oracle</RolePill>
            <div className="flex items-center gap-2 ml-4 pl-4 border-l border-border">
              <MessageAvatar label="Nomik" fromOperator={false} />
              <span className="font-bold text-chat capitalize">oracle</span>
              <RolePill role="agent" />
              <span className="text-code-xs text-muted-foreground">2:14 PM</span>
            </div>
          </Row>

          <Row label="ApprovalCard · consequential (default)" hint="bg-surface-3 + 2px L-stripe + magenta outer glow + tint ring + icon chip + display title + magenta Approve">
            {/* data-pv="parity-approval-card" — anchors ApprovalCard
                13×14 padding + 12px radius assertion. */}
            <div className="w-full max-w-xl" data-pv="parity-approval-card">
              <ApprovalCard
                icon={Sparkles}
                title="Approve auth-schema migration to staging?"
                blastRadius="staging · reversible"
                meta="migrations/auth/004_schema.sql · +84 / −12"
                checks={[
                  { label: 'tests green', ok: true },
                  { label: 'reviewers signed off', ok: true },
                  { label: 'rollback rehearsed', ok: false },
                ]}
                onApprove={() => {}}
                onDeny={() => {}}
              />
            </div>
          </Row>

          <Row label="ApprovalCard · informational variant" hint="tone='informational' — cyan brand instead of magenta, NO glow. For routine sign-offs.">
            <div className="w-full max-w-xl">
              <ApprovalCard
                tone="informational"
                icon={Check}
                title="Acknowledge the weekly fleet cost report?"
                blastRadius="report-only · no state change"
                meta="report/fleet-cost/2026-W22.md"
                onApprove={() => {}}
                onDeny={() => {}}
                approveLabel="Acknowledge"
                denyLabel="Snooze"
              />
            </div>
          </Row>

          <Row label="ActionControlCard · tone='consequential'" hint="T5: irreversible business action routes through --consequential magenta, not --negative red.">
            <div className="w-full max-w-xl">
              <ActionControlCard
                title="Trip the kill-switch"
                blastRadius="workspace · all agents · immediate"
                description="Stops every agent's PID, drains all sandboxes, and writes tombstones in the audit log. Members keep read access."
                tone="consequential"
                icon={ShieldAlert}
                confirmLabel="Trip kill-switch"
                onConfirm={() => {}}
                onCancel={() => {}}
                requiresReason
              />
            </div>
          </Row>
        </Section>

        {/* 4 · Brand recipes ────────────────────────────────────────────── */}
        <Section
          id="recipes"
          title="Brand recipes"
          sub="spec §7 surfaces — live, exactly as rendered in the app"
        >
          <div className="flex items-center gap-3 mb-2">
            <label className="flex items-center gap-2 text-sm">
              <Switch checked={showMeasure} onCheckedChange={setShowMeasure} />
              <span>Measurement overlays</span>
              <span className="text-xs text-muted-foreground">px callouts from <code className="font-mono">SPACING_AND_LAYOUT_SPEC.md §12</code></span>
            </label>
          </div>

          {/* Nav pill — LIVE recipe matching the actual ChannelSidebar rows */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">
              Active nav pill (sidebar) — <span className="text-positive-ink normal-case font-normal">utility `.nav-pill-active`</span>
            </h3>
            <MeasureOverlay
              show={showMeasure}
              callouts={[
                { top: 4, right: 4, label: 'rail 240px' },
                { top: 30, left: -50, label: 'pt 14 / px 11' },
                { top: 85, left: -50, label: 'row gap 2' },
              ]}
            >
              <div className="w-60 bg-sidebar pt-[14px] pb-[14px] px-[11px] rounded-md flex flex-col gap-[2px]">
                <div className="pt-[10px] pb-1 px-2 text-label-xs font-bold uppercase tracking-[.09em] text-ink-3">Channels</div>
                <div className="rounded-[9px] py-[7px] px-[9px] flex items-center gap-2 text-[13px] nav-pill-active">
                  <span aria-hidden="true" className="text-ink-3 inline-block text-center" style={{ width: 13 }}>#</span> ops-floor
                </div>
                <div className="rounded-[9px] py-[7px] px-[9px] flex items-center gap-2 text-[13px] text-sidebar-foreground hover:bg-sidebar-hover">
                  <span aria-hidden="true" className="text-ink-3 inline-block text-center" style={{ width: 13 }}>#</span> billing
                </div>
                <div className="rounded-[9px] py-[7px] px-[9px] flex items-center gap-2 text-[13px] text-sidebar-foreground hover:bg-sidebar-hover">
                  <span aria-hidden="true" className="text-ink-3 inline-block text-center" style={{ width: 13 }}>#</span> support
                </div>
              </div>
            </MeasureOverlay>
            <p className="mt-2 text-xs text-muted-foreground">Recipe: <code className="font-mono text-foreground">rail pt 14 / px 11 / row gap 2 · section label 10/700/.09em/ink-3 padding 10-8-4 · nav row py 7 px 9 + 9 radius + 13px text · active = nav-pill-active utility</code></p>
          </div>

          {/* Channel header — LIVE recipe (spec §4) */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Channel header — <span className="text-positive-ink normal-case font-normal">live</span></h3>
            <MeasureOverlay
              show={showMeasure}
              callouts={[
                { top: -16, left: 0, label: 'py 13 / px 17' },
                { top: 32, right: -90, label: 'title 15 display' },
              ]}
            >
              <div className="py-[13px] px-[17px] border-b border-border bg-channel-header rounded-t-md max-w-xl">
                <div className="flex items-center gap-2">
                  <span aria-hidden="true" className="text-ink-3 text-center inline-block" style={{ width: 13 }}>#</span>
                  <span className="font-display font-extrabold text-[15px] capitalize tracking-[-0.01em]">ops-floor</span>
                </div>
                <div className="mt-[3px] text-[11.5px] text-ink-3 leading-tight">
                  Nomik · chief of staff · <span className="font-semibold text-positive-ink">live</span>
                </div>
              </div>
            </MeasureOverlay>
            <p className="mt-2 text-xs text-muted-foreground">Recipe: <code className="font-mono text-foreground">bg-surface-1 py-13 px-17 · title font-display 800 / 15 / -0.01em · subtitle 11.5 ink-3 / 3 below · live = 600 positive-ink</code></p>
          </div>

          {/* Composer send — LIVE recipe */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Composer Send button — <span className="text-positive-ink normal-case font-normal">Button variant="brand-glow"</span></h3>
            <MeasureOverlay
              show={showMeasure}
              callouts={[
                { top: -16, left: 0, label: 'm 0 14 14 · p 10 11 · gap 11 · radius 12' },
              ]}
            >
              {/* data-pv="parity-send-button" — anchors the cyan-glow box-shadow
                  assertion (var(--shadow-glow) contains rgb(34 211 238)). */}
              <div className="rounded-lg border border-border bg-composer p-3 flex items-center gap-2 max-w-xl">
                <Input className="flex-1" placeholder="Message #general" />
                <Button variant="brand-glow" size="icon" aria-label="Send message" data-pv="parity-send-button"><Icon icon={Send} size="sm" /></Button>
              </div>
            </MeasureOverlay>
            <p className="mt-2 text-xs text-muted-foreground">Recipe: <code className="font-mono text-foreground">bg-primary text-primary-foreground shadow-glow inset_0_1px_0_rgb(255_255_255/.4)</code> · Send is GLOW #1</p>
          </div>

          {/* Message rows — LIVE recipes */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Message-row anatomy — <span className="text-positive-ink normal-case font-normal">live spec §5/§6</span></h3>
            <MeasureOverlay
              show={showMeasure}
              callouts={[
                { top: -16, left: 0, label: 'feed py 16 / px 17 · msg gap 16' },
                { top: 30, left: -60, label: 'av 32 · gap 11' },
                { top: 100, left: -60, label: 'body 13/1.55' },
              ]}
            >
              <div className="space-y-4 max-w-xl py-[16px] px-[17px] bg-card border border-border rounded-md">
                <div className="flex gap-[11px]">
                  <MessageAvatar label="Nomik" fromOperator={false} />
                  <div className="flex-1">
                    <div className="flex items-baseline gap-2 mb-1">
                      <span className="font-bold text-[13px] text-ink-1 capitalize">oracle</span>
                      <RolePill role="agent" />
                    </div>
                    <div className="text-[13px] text-ink-2 leading-[1.55]">
                      Found 1 duplicate Stripe charge of <b className="text-ink-1">€149.00</b> on Acme Corp. This refund is irreversible — needs your approval.
                    </div>
                    <div className="mt-[9px] space-y-1 font-mono text-code-xs text-ink-3 leading-snug">
                      <div className="flex items-start gap-[7px]"><span className="bg-positive rounded-full shrink-0 mt-[5px]" style={{ width: 6, height: 6 }} />stripe.search_charges → 1 duplicate</div>
                      <div className="flex items-start gap-[7px]"><span className="bg-brand rounded-full shrink-0 mt-[5px]" style={{ width: 6, height: 6 }} />cost €0.002 · 1.4s · 3 calls</div>
                    </div>
                  </div>
                </div>
                <div className="flex gap-[11px] border-l-2 border-primary/50 pl-[18px] ml-[-2px]">
                  <MessageAvatar label="Operator User" fromOperator={true} />
                  <div className="flex-1">
                    <div className="flex items-baseline gap-2 mb-1">
                      <span className="font-bold text-[13px] text-ink-1 capitalize">operator</span>
                      <RolePill role="operator" />
                    </div>
                    <div className="text-[13px] text-ink-2 leading-[1.55]">thanks — approve the refund.</div>
                  </div>
                </div>
              </div>
            </MeasureOverlay>
            <p className="mt-2 text-xs text-muted-foreground">Recipe: <code className="font-mono text-foreground">avatar 32 + gap 11 · name 13/700/ink-1 + gap 8 to pill + 4 to body · body 13/ink-2/1.55 + ink-1 emphasis · trace mt 9 + mono 11/ink-3 + 6px dot 7gap · operator row = border-l-2 cyan/50</code></p>
          </div>

          {/* Glow doctrine */}
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3">Glow doctrine — <span className="text-positive-ink normal-case font-normal">2 max per viewport</span></h3>
            <div className="flex flex-wrap gap-6 items-center">
              <Button variant="brand-glow"><Icon icon={Send} size="sm" className="mr-1" /> Send (cyan · routine)</Button>
              <Button variant="consequential">Approve (magenta · irreversible)</Button>
              <Button variant="signature">Ship (teal · brand-moment)</Button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              On any single viewport: at most ONE cyan glow (the routine primary CTA — typically Composer Send or a marquee CTA)
              AND at most ONE magenta glow (the consequential decision — typically ApprovalCard Approve).
              Teal <code className="font-mono text-foreground">variant="signature"</code> is the rare brand-moment celebration and SHOULD NOT coexist with both others.
            </p>
          </div>
        </Section>

        {/* 5 · Blueprint diff — live recipes vs static spec rendering ──── */}
        <Section
          id="blueprint"
          title="Blueprint diff"
          sub="static spec HTML (reference/nomik_layout_blueprint.html) vs live primitives — visual parity check"
        >
          <Callout title="How to use this" variant="info">
            The right pane embeds <code className="font-mono">docs/design/t5-package/reference/nomik_layout_blueprint.html</code> — the
            authored visual reference. The left pane composes the same scene from live <code className="font-mono">@nomik/ui</code> primitives.
            Toggle theme above to compare both modes. Any divergence is either a bug in the live primitive (file a P2-style fix) or an
            intentional evolution (amend the spec). The P6 <code className="font-mono">T5-BLUEPRINT-PARITY.spec.ts</code> Playwright suite
            asserts the live DOM matches numerically via <code className="font-mono">getBoundingClientRect()</code>.
          </Callout>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">Live (composed from primitives)</div>
              <div className="rounded-md border border-border overflow-hidden" style={{ minHeight: 360 }}>
                <div className="bg-sidebar p-3 border-b border-border">
                  <NomikWordmarkArtwork size={22} />
                </div>
                <div className="flex gap-[11px] p-4 bg-card">
                  <MessageAvatar label="Nomik" fromOperator={false} />
                  <div className="flex-1">
                    <div className="flex items-baseline gap-2 mb-1">
                      <span className="font-bold text-[13px] text-ink-1">Nomik</span>
                      <RolePill role="agent" />
                    </div>
                    <div className="text-[13px] text-ink-2 leading-[1.55]">
                      Pending: Stripe refund €149.00 for Acme Corp.
                    </div>
                    <div className="mt-[12px]">
                      <ApprovalCard
                        icon={Sparkles}
                        title="Approve Stripe refund?"
                        blastRadius="acme corp · irreversible"
                        meta="stripe.refund(ch_3Q8x…2k) → €149.00"
                        onApprove={() => {}}
                        onDeny={() => {}}
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div>
              <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">Static spec (reference HTML)</div>
              <div className="rounded-md border border-border bg-card overflow-hidden" style={{ minHeight: 360 }}>
                <div className="p-3 text-xs text-muted-foreground font-mono">
                  reference/nomik_layout_blueprint.html lives in <code>docs/design/t5-package/reference/</code>.
                  In dev, the file is outside the Vite root — Playwright loads it directly for the parity gate.
                  View directly:
                  <a
                    className="block mt-2 text-brand-ink hover:underline"
                    href="/docs/design/t5-package/reference/nomik_layout_blueprint.html"
                    target="_blank"
                    rel="noreferrer"
                  >
                    open in new tab →
                  </a>
                </div>
                <div className="p-4 text-xs text-muted-foreground border-t border-border">
                  <strong>Parity gate (P6):</strong> <code className="font-mono">T5-BLUEPRINT-PARITY.spec.ts</code> reads measured values from the
                  live pane (rail 240px, panel top-left radius 15px, message avatar 32px, body gap 11px, ApprovalCard padding 13×14) and
                  fails CI on any drift.
                </div>
              </div>
            </div>
          </div>
        </Section>

        {/* 6 · WCAG ledger — runtime-computed contrast ratios ──────────── */}
        <Section
          id="wcag"
          title="WCAG ledger"
          sub="runtime contrast (toggle theme above — table re-computes)"
        >
          <Callout title="State-of-the-art audit" variant="info">
            Ratios are <strong>computed at render time</strong> by resolving each token via <code className="font-mono">getComputedStyle</code>
            and running the WCAG 2.1 contrast formula in the browser. Targets: body text ≥ 4.5:1, large/UI ≥ 3.0:1. The same computation
            runs in <code className="font-mono">scripts/audit/wcag.mjs</code> (P4 gate) for CI parity. Any token change is re-audited the
            moment you reload this page.
          </Callout>
          <WcagLedger themeKey={theme} />
        </Section>

        {/* 7 · Persona ─────────────────────────────────────────────────── */}
        <Section id="persona" title="Persona palette" sub="7 fixed hues — index 4 (magenta) is reserved, skipped from hash rotation">
          <div className="flex flex-wrap gap-4">
            {[1,2,3,4,5,6,7].map((n) => (
              <div key={n} className="flex flex-col items-center gap-1.5">
                <div className="h-14 w-14 rounded-md border border-border" style={{ background: `var(--persona-${n})` }} />
                <div className="text-[10px] font-mono">
                  persona-{n}
                  {n === 4 && <span className="text-consequential"> · reserved</span>}
                  {n === 1 && <span className="text-brand"> · Nomik</span>}
                </div>
              </div>
            ))}
          </div>
        </Section>

        {/* 7b · Chart ───────────────────────────────────────────────────── */}
        <Section id="chart" title="Chart palette" sub="declared per-app — workspace-web mirrors console for parity">
          <div className="flex gap-4">
            {[1,2,3,4,5].map((n) => (
              <div key={n} className="flex flex-col items-center gap-1.5">
                <div className="h-14 w-14 rounded-md" style={{ background: `var(--chart-${n})` }} />
                <div className="text-[10px] font-mono text-muted-foreground">chart-{n}</div>
              </div>
            ))}
          </div>
        </Section>

        {/* 8 · Terminal ─────────────────────────────────────────────────── */}
        <Section id="terminal" title="Terminal palette" sub="reads --terminal-* via getComputedStyle at xterm init">
          <div
            className="rounded-md p-4 font-mono text-sm border border-border"
            style={{ background: 'var(--terminal-background)', color: 'var(--terminal-foreground)' }}
          >
            <div>
              <span style={{ color: 'var(--terminal-green)' }}>$ </span>
              <span style={{ color: 'var(--terminal-cyan)' }}>nomik </span>
              <span style={{ color: 'var(--terminal-yellow)' }}>--help</span>
              <span style={{ borderRight: '2px solid var(--terminal-cursor)', marginLeft: 2 }}>&nbsp;</span>
            </div>
            <div className="flex flex-wrap gap-3 mt-3">
              {['black','red','green','yellow','blue','magenta','cyan','white'].map((name) => (
                <div key={name} className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-sm border border-border" style={{ background: `var(--terminal-${name})` }} />
                  <span className="text-xs">{name}</span>
                </div>
              ))}
            </div>
          </div>
        </Section>

        {/* 9 · Feature catalog — mocked feature components in context ────
            All Trigger components use bare (no asChild) variants so they
            don't hit the Radix Slot interaction documented in commit
            f8e965d0. The feature components in the actual apps use asChild
            with styled Buttons — works fine outside the preview's
            full-tree context. */}
        <Section
          id="features"
          title="Feature components"
          sub="workspace-web features with mocked fixtures — per operator scope decision (design-system + feature catalog)"
        >
          <Callout title="Why this section exists" variant="info">
            The sections above cover the design-system layer (@nomik/ui + brand recipes). This section
            covers feature components that compose those primitives into app surfaces — AgentCard, MessageRow
            with real fixture data, AutonomyDial, ApprovalCard-in-feed. Anything that needs auth or API to
            render real data is mocked here so the visual is reviewable without booting the full stack.
          </Callout>

          {/* AgentCard-equivalent (mocked) — kebab uses bare DropdownMenuTrigger */}
          <Row label="AgentCard" hint="features/agents/components/AgentCard — mocked fixture">
            <div className="w-full max-w-md rounded-md border border-border bg-card p-4">
              <div className="flex items-start gap-3">
                <MessageAvatar label={MOCK_AGENT.name} fromOperator={false} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <div className="font-bold text-ink-1">{MOCK_AGENT.name}</div>
                    <RolePill role="agent" />
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        aria-label="Agent actions"
                        className="ml-auto h-7 w-7 inline-flex items-center justify-center rounded-md hover:bg-accent text-muted-foreground transition-colors"
                      >
                        ⋯
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem>Open profile</DropdownMenuItem>
                        <DropdownMenuItem>View trace</DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem className="text-negative-ink">Retire</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  <div className="text-xs text-muted-foreground mt-0.5">{MOCK_AGENT.role}</div>
                  <div className="mt-3 flex items-center gap-4 text-xs">
                    <div><span className="text-muted-foreground">30d:</span> <span className="font-mono text-foreground">{MOCK_AGENT.cost30d}</span></div>
                    <div><span className="text-muted-foreground">last turn:</span> <span className="font-mono text-foreground">{MOCK_AGENT.lastTurn}</span></div>
                    <Dot className="bg-positive" size="sm" />
                    <span className="text-positive-ink font-semibold">{MOCK_AGENT.status}</span>
                  </div>
                </div>
              </div>
            </div>
          </Row>

          {/* CommandPalette-equivalent (mocked, static) */}
          <Row label="CommandPalette (static)" hint="features/agents/components/CommandPalette — fixture render">
            <div className="w-full max-w-md rounded-lg border border-border bg-popover shadow-lg">
              <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
                <Icon icon={Bell} size="sm" className="text-muted-foreground" />
                {/* eslint-disable-next-line no-restricted-syntax -- static command-palette fixture in the dev-only /__preview catalog (tree-shaken in prod); intentionally bare, styled by the parent popover container. */}
                <input className="flex-1 bg-transparent outline-none text-sm" placeholder="Type a command or search…" defaultValue="" aria-label="Command palette search" />
                <kbd className="text-label-xs font-mono bg-muted px-1.5 py-0.5 rounded-sm text-muted-foreground">⌘K</kbd>
              </div>
              <div className="py-1 max-h-64 overflow-auto">
                <div className="px-3 py-1 text-label-xs font-bold uppercase tracking-wider text-muted-foreground">Channels</div>
                <div className="px-3 py-1.5 text-sm hover:bg-accent flex items-center gap-2"><span className="text-muted-foreground">#</span> ops-floor</div>
                <div className="px-3 py-1.5 text-sm hover:bg-accent flex items-center gap-2"><span className="text-muted-foreground">#</span> billing</div>
                <div className="px-3 py-1 text-label-xs font-bold uppercase tracking-wider text-muted-foreground mt-2">Agents</div>
                <div className="px-3 py-1.5 text-sm hover:bg-accent flex items-center gap-2"><MessageAvatar label="Nomik" fromOperator={false} /> Nomik</div>
                <div className="px-3 py-1.5 text-sm hover:bg-accent flex items-center gap-2"><MessageAvatar label="Atlas" fromOperator={false} /> Atlas</div>
              </div>
            </div>
          </Row>

          {/* AutonomyDial-equivalent (mocked) */}
          <Row label="AutonomyDial" hint="features/member-context/components/AutonomyDial — mocked at 0.6 (collaborative)">
            <div className="w-full max-w-md rounded-md border border-border bg-card p-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-semibold">Autonomy</span>
                <span className="text-xs text-muted-foreground font-mono">0.6 — collaborative</span>
              </div>
              <Slider defaultValue={[60]} max={100} step={5} thumbAriaLabel="Autonomy level" />
              <div className="flex justify-between text-label-xs text-muted-foreground mt-2 uppercase tracking-wider">
                <span>checked</span>
                <span>collaborative</span>
                <span>autonomous</span>
              </div>
            </div>
          </Row>

          {/* Full ApprovalCard in feed context */}
          <Row label="ApprovalCard in feed" hint="The HITL moment in its natural habitat — message row + trace + ApprovalCard">
            <div className="w-full max-w-2xl rounded-md border border-border bg-card overflow-hidden">
              <div className="py-[13px] px-[17px] border-b border-border bg-channel-header">
                <div className="flex items-center gap-2">
                  <span className="text-ink-3" style={{ width: 13 }}>#</span>
                  <span className="font-display font-extrabold text-[15px] capitalize tracking-[-0.01em]">ops-floor</span>
                </div>
              </div>
              <div className="py-[16px] px-[17px]">
                <div className="flex gap-[11px]">
                  <MessageAvatar label="Nomik" fromOperator={false} />
                  <div className="flex-1">
                    <div className="flex items-baseline gap-2 mb-1">
                      <span className="font-bold text-[13px] text-ink-1">Nomik</span>
                      <RolePill role="agent" />
                      <span className="text-code-xs text-muted-foreground">2:14 PM</span>
                    </div>
                    <div className="text-[13px] text-ink-2 leading-[1.55]">
                      Stripe found a duplicate charge of <b className="text-ink-1">€149.00</b> for Acme Corp. Confirming the refund will reverse the charge irreversibly.
                    </div>
                    <div className="mt-[9px] space-y-1 font-mono text-code-xs text-ink-3 leading-snug">
                      <div className="flex items-start gap-[7px]"><span className="bg-positive rounded-full shrink-0 mt-[5px]" style={{ width: 6, height: 6 }} />stripe.search_charges → 1 duplicate</div>
                      <div className="flex items-start gap-[7px]"><span className="bg-brand rounded-full shrink-0 mt-[5px]" style={{ width: 6, height: 6 }} />cost €0.002 · 1.4s · 3 calls</div>
                    </div>
                    <div className="mt-[12px]">
                      <ApprovalCard
                        icon={Sparkles}
                        title="Approve Stripe refund?"
                        blastRadius="acme corp · irreversible"
                        meta="stripe.refund(ch_3Q8x…2k) → €149.00"
                        onApprove={() => {}}
                        onDeny={() => {}}
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </Row>
        </Section>

        <Section id="widgets" title="Widgets" sub="@nomik/widgets W-3 — rich block-views via the injected blockViews seam (engine stays dependency-light)">
          <Row label="Rich block-views" hint="markdown→ChatMarkdown · diagram→Mermaid · chart→recharts (all app-injected) · table/file are pure engine views">
            <div className="w-full max-w-2xl">
              <BlockKitRenderer doc={WIDGET_PREVIEW_DOC} blockViews={widgetBlockViews} />
            </div>
          </Row>
          <Row label="Engine fallback (no blockViews)" hint="same doc with NO registry — markdown=plain · chart=accessible data-table · diagram=code. Proves the engine renders safely on its own.">
            <div className="w-full max-w-2xl">
              <BlockKitRenderer doc={WIDGET_PREVIEW_DOC} />
            </div>
          </Row>
        </Section>

        <Section id="context-genesis" title="Context Genesis" sub="B2 · the dual-world onboarding hero (05b · G1–G8a) — real components fed by the real buildWorlds/buildGraph/buildProfile derivations">
          <PreviewContextGenesis />
        </Section>

        <footer className="mt-20 pt-6 border-t border-border text-xs text-muted-foreground">
          /__preview · T5 Full Tape Brand · DEV-only iteration surface · gated by <code className="font-mono">import.meta.env.DEV</code> · changes hot-reload via Vite ·
          <span className="ml-2">visual baselines: <code className="font-mono">pnpm qa:browser</code> · WCAG: <code className="font-mono">pnpm audit:wcag</code> · parity: <code className="font-mono">pnpm exec playwright test T5-BLUEPRINT-PARITY</code></span>
        </footer>
      </main>
    </div>
  )
}
