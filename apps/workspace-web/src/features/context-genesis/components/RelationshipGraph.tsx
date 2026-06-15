import { Card, cn, Icon, TooltipHint } from '@nomik/ui'
import { Search } from 'lucide-react'
import type { GraphModel, GraphNode, ProjectedView } from '../lib/types'
import { worldVar, WORLD_STYLE } from '../lib/worldStyle'

// Context Genesis (B2 · G4) — under both worlds, one resolved relationship graph. People & orgs are
// nodes, relationships are edges; the two worlds are a COLOURING of one graph, not two databases. The
// profile is a READ of this, never a reconciliation. The SVG is an accessible image (role=img +
// summary); provenance is reached from the parallel node list below (keyboard-first), so the picture is
// never the only way in. All colours are CSS vars (no hex) → they track the theme.

interface RelationshipGraphProps {
  graph: GraphModel & { hidden: number }
  clamp: ProjectedView['clamp']
  onOpenEntity: (recordId: string, label: string) => void
  loading?: boolean
}

export function RelationshipGraph({ graph, clamp, onOpenEntity, loading }: RelationshipGraphProps) {
  const realNodes = graph.nodes.filter((n) => !n.isYou)
  if (!loading && realNodes.length === 0) {
    return (
      <Card className="p-8 text-center">
        <p className="text-sm text-foreground">No relationships to show yet.</p>
        <p className="mt-1 text-sm text-muted-foreground">Your resolved graph appears here once your worlds are built and confirmed.</p>
      </Card>
    )
  }
  const byId = new Map(graph.nodes.map((n) => [n.recordId, n]))
  const summary = `Relationship graph: ${realNodes.length} entities, ${graph.links.length} relationships, you at the centre.`

  return (
    <Card>
      <svg
        viewBox={`0 0 ${graph.width} ${graph.height}`} width="100%" preserveAspectRatio="xMidYMid meet"
        role="img" aria-label={summary} className={cn('block', loading && 'opacity-60')}
      >
        {/* world washes */}
        <rect x="0" y="0" width={graph.width / 2} height={graph.height} fill={worldVar('personal')} opacity="0.05" />
        <rect x={graph.width / 2} y="0" width={graph.width / 2} height={graph.height} fill={worldVar('professional')} opacity="0.05" />
        <line x1={graph.width / 2} y1="0" x2={graph.width / 2} y2={graph.height} stroke="var(--border)" strokeDasharray="3 5" />

        {/* edges (under nodes) */}
        <g>
          {graph.links.map((l) => {
            const a = byId.get(l.from); const b = byId.get(l.to)
            if (!a || !b) return null
            return (
              <g key={l.id}>
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={worldVar(l.world)} strokeWidth="1.3" opacity="0.5" />
                <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 3} textAnchor="middle" fontSize="9" style={{ fill: 'var(--muted-foreground)' }}>{l.label}</text>
              </g>
            )
          })}
        </g>

        {/* nodes */}
        {graph.nodes.map((n) => <GraphCircle key={n.recordId} n={n} />)}
      </svg>

      {/* PROJECTION chips — the profile values projected from the edges */}
      <div className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2">
        <span className="font-mono text-[var(--text-size-label-xs)] text-muted-foreground">PROJECTION →</span>
        {realNodes.slice(0, 6).map((n) => {
          const w = n.world ? WORLD_STYLE[n.world] : null
          return (
            <button
              key={n.recordId} type="button" onClick={() => onOpenEntity(n.recordId, n.label)}
              aria-label={`Open ${n.label} — why did it know?`}
              className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs hover:bg-muted', w ? `${w.border} ${w.text}` : 'border-border text-foreground')}
            >
              <Icon icon={Search} size="xs" aria-hidden="true" />{n.label}
            </button>
          )
        })}
        {graph.hidden > 0 && <span className="text-xs text-muted-foreground">+{graph.hidden} more</span>}
        {clamp.hopsClamped > 0 && (
          <TooltipHint label="Your topic connects to things outside this lens">
            <span aria-label="Your topic connects to things outside this lens" className="ml-auto font-mono text-[var(--text-size-label-xs)] text-muted-foreground">
              {clamp.hopsClamped} out of reach
            </span>
          </TooltipHint>
        )}
      </div>
    </Card>
  )
}

function GraphCircle({ n }: { n: GraphNode }) {
  if (n.isYou) {
    return (
      <g>
        <circle cx={n.x} cy={n.y} r={n.r} fill="var(--foreground)" />
        <text x={n.x} y={n.y - 1} textAnchor="middle" fontSize="11" fontWeight="700" style={{ fill: 'var(--background)' }}>YOU</text>
        {n.sublabel && <text x={n.x} y={n.y + 11} textAnchor="middle" fontSize="8" style={{ fill: 'var(--muted-foreground)' }}>{n.sublabel}</text>}
      </g>
    )
  }
  const stroke = worldVar(n.world)
  return (
    <g>
      <circle cx={n.x} cy={n.y} r={n.r} fill="var(--card)" stroke={stroke} strokeWidth="1.5" />
      <text x={n.x} y={n.y + 3} textAnchor="middle" fontSize="10" fontWeight="600" style={{ fill: stroke }}>{truncate(n.label, n.r)}</text>
    </g>
  )
}

function truncate(s: string, r: number): string {
  const max = Math.max(4, Math.floor(r / 3.2))
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}
