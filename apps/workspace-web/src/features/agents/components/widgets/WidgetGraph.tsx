import { memo, useMemo } from 'react'
import {
  ReactFlow,
  Background,
  Handle,
  Position,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import dagre from '@dagrejs/dagre'
import type { GraphBlock } from '@nomik/widgets/types'

// App-injected RICH renderer for the widget `graph` block. The engine ships an
// accessible node/edge-list fallback; this upgrades it to a laid-out @xyflow DAG
// via the BlockKitRenderer `blockViews` seam — so @nomik/widgets never bundles
// xyflow/dagre. READ-ONLY: a widget graph is a view, not an editor. Reuses the
// proven dagre-layout + custom-node + token-handle pattern from WorkflowDagEditor
// (T5-themed node so it's dark-mode-safe; default xyflow nodes hardcode light).

const NODE_W = 168
const NODE_H = 40

interface GraphNodeData {
  label: string
  direction: 'TB' | 'LR'
}

function GraphNodeImpl({ data }: NodeProps) {
  const d = data as unknown as GraphNodeData
  const isLR = d.direction === 'LR'
  return (
    <div className="rounded-md border border-border bg-surface-2 px-3 py-1.5 text-xs font-medium text-foreground shadow-sm">
      <Handle type="target" position={isLR ? Position.Left : Position.Top} className="!h-2 !w-2 !bg-border" />
      <span className="block max-w-[14rem] truncate">{d.label}</span>
      <Handle type="source" position={isLR ? Position.Right : Position.Bottom} className="!h-2 !w-2 !bg-border" />
    </div>
  )
}
const GraphNode = memo(GraphNodeImpl)

const NODE_TYPES = { graphNode: GraphNode } as const
const FIT_VIEW_OPTIONS = { padding: 0.18, maxZoom: 1.2 } as const
const PRO_OPTIONS = { hideAttribution: true } as const

/** GraphBlock (nodes + directed edges) → laid-out xyflow nodes/edges via dagre.
 *  Edges with a missing endpoint are skipped (defensive); dagre returns centre
 *  coords, xyflow wants top-left, so we translate. */
function buildFlow(block: GraphBlock): { nodes: Node[]; edges: Edge[] } {
  const direction = block.direction ?? 'TB'
  const g = new dagre.graphlib.Graph()
  g.setDefaultEdgeLabel(() => ({}))
  g.setGraph({ rankdir: direction, nodesep: 32, ranksep: 56, marginx: 8, marginy: 8 })
  for (const n of block.nodes) g.setNode(n.id, { width: NODE_W, height: NODE_H })
  for (const e of block.edges) {
    if (g.hasNode(e.from) && g.hasNode(e.to)) g.setEdge(e.from, e.to)
  }
  dagre.layout(g)

  const nodes: Node[] = block.nodes.map((n) => {
    const p = g.node(n.id)
    return {
      id: n.id,
      type: 'graphNode',
      data: { label: n.label, direction },
      position: p ? { x: p.x - NODE_W / 2, y: p.y - NODE_H / 2 } : { x: 0, y: 0 },
    }
  })
  const edges: Edge[] = block.edges.map((e, i) => ({
    id: `e${i}`,
    source: e.from,
    target: e.to,
    type: 'smoothstep',
    ...(e.label ? { label: e.label } : {}),
  }))
  return { nodes, edges }
}

export function WidgetGraph({ block }: { block: GraphBlock }) {
  const { nodes, edges } = useMemo(() => buildFlow(block), [block])
  return (
    <figure className="widget-graph-rich m-0 flex flex-col gap-1">
      <div className="h-64 w-full overflow-hidden rounded-md border border-border bg-surface-1">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={FIT_VIEW_OPTIONS}
          proOptions={PRO_OPTIONS}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          zoomOnScroll={false}
        >
          <Background gap={24} size={1} />
        </ReactFlow>
      </div>
      {block.caption ? <figcaption className="text-xs text-muted-foreground">{block.caption}</figcaption> : null}
    </figure>
  )
}
