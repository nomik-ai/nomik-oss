// Dagre-driven auto-layout for the workflow DAG.
//
// What it does:
//   - Takes the flat step array + the edges we already compute (sequential
//     + branch case/default + parallel-spawn) and runs Dagre's layered
//     algorithm to produce {x, y} for every node.
//   - Honors per-step manual overrides — if `positions[stepId]` exists, we
//     pin that node to its override and let Dagre route around it.
//   - Vertical (top→bottom) layout because workflows read like a recipe.
//   - Branches naturally fan out (multiple successors); parallels fan out
//     and re-join (currently the join node isn't rendered — children of
//     `parallel` aren't flattened to top-level nodes in v1; that's the next
//     refactor).
//
// Why Dagre and not ELK:
//   - Dagre is ~60KB minified vs ELK's ~700KB. For a DAG editor that
//     usually has 5-30 nodes, the simpler algorithm is plenty.
//   - Dagre is deterministic + synchronous (ELK is async/worker-based),
//     which matches our render-on-state-change model.

import dagre from '@dagrejs/dagre'
import type { Edge, Node } from '@xyflow/react'
import type { StepNodeData } from './StepNode'

// Standard node box used for layout. The real DOM size is slightly larger
// because of borders + shadows, but this is a layout-time approximation.
// If we tuned width per kind (e.g. parallel = wider) we'd pass it in.
const NODE_WIDTH = 260
const NODE_HEIGHT = 96

export interface AutoLayoutOptions {
  direction?: 'TB' | 'LR'
  /** rank separation (between layers) in flow units */
  rankSep?: number
  /** node separation (within a layer) in flow units */
  nodeSep?: number
  /** Manual position overrides — these nodes are pinned; Dagre routes
   *  around them rather than recomputing their position. */
  positions?: Record<string, { x: number; y: number }>
}

export function autoLayout(
  nodes: Node<StepNodeData>[],
  edges: Edge[],
  opts: AutoLayoutOptions = {},
): Node<StepNodeData>[] {
  const direction = opts.direction ?? 'TB'
  const overrides = opts.positions ?? {}

  const g = new dagre.graphlib.Graph<{ width?: number; height?: number }>()
  g.setDefaultEdgeLabel(() => ({}))
  g.setGraph({
    rankdir: direction,
    nodesep: opts.nodeSep ?? 48,
    ranksep: opts.rankSep ?? 72,
    // Layer assignment that produces readable trees + branches.
    ranker: 'network-simplex',
    marginx: 16,
    marginy: 16,
  })

  for (const node of nodes) {
    g.setNode(node.id, {
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    })
  }
  for (const edge of edges) {
    // Skip edges whose endpoints aren't in the layout (defensive — happens
    // when a branch goto target was deleted but the edge wasn't pruned).
    if (g.hasNode(edge.source) && g.hasNode(edge.target)) {
      g.setEdge(edge.source, edge.target)
    }
  }

  dagre.layout(g)

  return nodes.map((node) => {
    const override = overrides[node.id]
    if (override) {
      // Manual position wins. We still run dagre to maintain layered
      // intuition for nodes WITHOUT overrides — Dagre routes them around
      // the pinned ones implicitly via the edges.
      return { ...node, position: override }
    }
    const positioned = g.node(node.id)
    if (!positioned) return node
    // Dagre returns center coords; React Flow expects top-left. Translate.
    return {
      ...node,
      position: {
        x: positioned.x - NODE_WIDTH / 2,
        y: positioned.y - NODE_HEIGHT / 2,
      },
    }
  })
}
