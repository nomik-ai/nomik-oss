import { useCallback, useMemo, useRef, useState } from 'react'
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeMouseHandler,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { StepBase, StepKind } from '../../api/types'
import { STEP_KIND_META, STEP_KIND_ORDER } from './stepIconography'
import { STEP_KIND_DRAG_MIME, getCurrentDragKind } from './StepPalette'
import { StepNode, type StepNodeData } from './StepNode'
import { autoLayout } from './autoLayout'

// Synthetic id reserved for the drag-preview ghost. Excluded from the
// React Flow node list once the user drops or leaves the canvas.
const PREVIEW_NODE_ID = '__nomik_drop_preview__'

interface Props {
  steps: StepBase[]
  /** Multi-select set. Single = the only-selected step's id; empty = nothing
   *  selected. Cmd/Shift+click toggles membership; plain click replaces. */
  selection: Set<string>
  onSelect: (stepId: string | null, additive?: boolean) => void
  // Drag-from-palette drop. When undefined, the canvas refuses drops (e.g.
  // RunDetail view is read-only).
  onDropStepKind?: (kind: StepKind, position: { x: number; y: number }) => void
  // UI-only position overrides per stepId. Steps without an override fall
  // back to auto-layout (vertical lane). Positions don't round-trip with
  // the YAML/JSON spec — they're a presentation concern, not runner state.
  nodePositions?: Record<string, { x: number; y: number }>
  onNodeMove?: (stepId: string, position: { x: number; y: number }) => void
  // Optional live status per stepId — RunDetailPage uses this; the editor
  // mode passes none and renders the canvas without status pills.
  liveStatus?: Record<string, StepNodeData['status']>
}

// Recursive walk: collect every step (top-level + nested via parallel
// children) into a flat list. The returned `nested` set names the steps
// that live inside a parallel branch so the rendering pass can skip the
// fall-through sequential edge between the parallel node and what comes
// after it in the array (the parallel's children are NOT its successor).
function collectAllSteps(steps: StepBase[]): { all: StepBase[]; nested: Set<string> } {
  const all: StepBase[] = []
  const nested = new Set<string>()
  const walk = (list: StepBase[], parentParallelId: string | null) => {
    for (const step of list) {
      all.push(step)
      if (parentParallelId) nested.add(step.id)
      if (step.kind === 'parallel') {
        const children = (step as unknown as { children?: StepBase[][] }).children
        if (Array.isArray(children)) {
          for (const branch of children) walk(branch, step.id)
        }
      }
    }
  }
  walk(steps, null)
  return { all, nested }
}

// Compute nodes + edges. Layout is done in a second pass via Dagre — this
// function just builds the GRAPH (who's connected to whom). Sequential
// adjacency + branch case/default + parallel fan-out all become real
// edges so Dagre can lay them out as a proper DAG.
function buildGraph(
  steps: StepBase[],
  selection: Set<string>,
  liveStatus?: Record<string, StepNodeData['status']>,
): { nodes: Node<StepNodeData>[]; edges: Edge[] } {
  const { all: allSteps, nested } = collectAllSteps(steps)
  const stepIds = new Set(allSteps.map((s) => s.id))
  // Steps that are reached via a branch goto — they should NOT also have a
  // sequential adjacency edge from their array-predecessor (otherwise the
  // graph gets crowded with phantom "fall-through" edges that don't exist
  // at runtime).
  const branchTargets = new Set<string>()
  for (const step of allSteps) {
    if (step.kind !== 'branch') continue
    const cases = (step as unknown as { cases?: { goto?: string }[] }).cases ?? []
    for (const c of cases) if (c.goto && stepIds.has(c.goto)) branchTargets.add(c.goto)
    const def = (step as unknown as { default?: { goto?: string } }).default
    if (def?.goto && stepIds.has(def.goto)) branchTargets.add(def.goto)
  }

  const nodes: Node<StepNodeData>[] = allSteps.map((step) => ({
    id: step.id,
    type: 'step',
    // Provisional position — autoLayout() rewrites it before render.
    position: { x: 0, y: 0 },
    data: {
      step,
      isSelected: selection.has(step.id),
      status: liveStatus?.[step.id],
    },
    selectable: true,
  }))

  const edges: Edge[] = []

  // Sequential adjacency for top-level steps. Children of parallel branches
  // are handled separately below (each branch is its own sequential chain
  // that fans out from the parallel parent). Skips:
  //   • predecessor is a `branch` — case/default edges below carry it
  //   • successor is a branch goto target — avoids double-edges
  //   • predecessor is a `parallel` — the next sequential step is the join
  //     point of the parallel, which we show via the fan-out + leave
  //     implicit (a future enhancement could draw the join explicitly).
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1]
    const curr = steps[i]
    if (prev.kind === 'branch') continue
    if (prev.kind === 'parallel') continue
    if (branchTargets.has(curr.id)) continue
    edges.push({
      id: `${prev.id}->${curr.id}`,
      source: prev.id,
      target: curr.id,
      type: 'smoothstep',
    })
  }

  // Sequential adjacency WITHIN each parallel branch — each branch in
  // children[] is its own ordered chain that runs as one parallel
  // coroutine. Edges connect adjacent steps inside the branch; the first
  // step of each branch picks up the fan-out edge below. Iterating
  // `allSteps` (not `steps`) so nested parallels (parallel-inside-parallel)
  // also get their branch adjacency.
  for (const step of allSteps) {
    if (step.kind !== 'parallel') continue
    const children = (step as unknown as { children?: StepBase[][] }).children
    if (!Array.isArray(children)) continue
    for (const branch of children) {
      for (let i = 1; i < branch.length; i++) {
        const prev = branch[i - 1]
        const curr = branch[i]
        edges.push({
          id: `${prev.id}->${curr.id}`,
          source: prev.id,
          target: curr.id,
          type: 'smoothstep',
        })
      }
    }
  }

  // Branch case + default edges — these are the REAL routing edges; rendered
  // with subtle styling + a label so a reader can see "case" vs "default".
  const branchAccent = STEP_KIND_META.branch.accent
  for (const step of steps) {
    if (step.kind !== 'branch') continue
    const cases = (step as unknown as { cases?: { goto?: string; when?: string }[] }).cases ?? []
    for (const [idx, c] of cases.entries()) {
      if (c.goto && stepIds.has(c.goto)) {
        edges.push({
          id: `${step.id}--case-${idx}-->${c.goto}`,
          source: step.id,
          target: c.goto,
          type: 'smoothstep',
          label: c.when ? truncate(c.when, 20) : `case ${idx + 1}`,
          labelStyle: { fontSize: 10, fill: 'var(--color-muted-foreground)' },
          style: { stroke: branchAccent, strokeDasharray: '4 3' },
        })
      }
    }
    const def = (step as unknown as { default?: { goto?: string } }).default
    if (def?.goto && stepIds.has(def.goto)) {
      edges.push({
        id: `${step.id}--default-->${def.goto}`,
        source: step.id,
        target: def.goto,
        type: 'smoothstep',
        label: 'default',
        labelStyle: { fontSize: 10, fill: 'var(--color-muted-foreground)' },
        style: { stroke: branchAccent, strokeDasharray: '4 3' },
      })
    }
  }

  // Parallel fan-out edges — the parallel node points to the FIRST step
  // of each child branch. Styling matches branch case edges (dashed +
  // accent-tinted + labeled) so a reader can immediately tell "this fork
  // is concurrent, not conditional." `strategy` rides on the label so the
  // visual distinguishes `all` (join) / `race` (first wins) / `any_n`
  // (N wins). Iterating `allSteps` for nested-parallel coverage.
  const parallelAccent = STEP_KIND_META.parallel.accent
  for (const step of allSteps) {
    if (step.kind !== 'parallel') continue
    const children = (step as unknown as { children?: StepBase[][] }).children
    if (!Array.isArray(children) || children.length === 0) continue
    const strategy = (step as unknown as { strategy?: string }).strategy ?? 'all'
    const n = (step as unknown as { n?: number }).n
    const branchLabel = strategy === 'any_n' && n ? `any ${n}` : strategy
    children.forEach((branch, idx) => {
      const head = branch[0]
      if (!head || !stepIds.has(head.id)) return
      edges.push({
        id: `${step.id}--par-${idx}-->${head.id}`,
        source: step.id,
        target: head.id,
        type: 'smoothstep',
        label: idx === 0 ? branchLabel : undefined,
        labelStyle: { fontSize: 10, fill: 'var(--color-muted-foreground)' },
        style: { stroke: parallelAccent, strokeDasharray: '2 4' },
      })
    })
  }
  // `nested` exposed for future tooling that needs to distinguish nested
  // vs top-level steps (e.g. positioning hints that pin nested steps
  // inside their parent's lane).
  void nested

  return { nodes, edges }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max - 1) + '…'
}

const NODE_TYPES = { step: StepNode } as const
// Module-level so the references are stable — React Flow's StoreUpdater tracks
// `fitViewOptions` (and re-reads proOptions), so inline object literals here
// churn its store on every render.
const FIT_VIEW_OPTIONS = { padding: 0.2, maxZoom: 1.1 } as const
const PRO_OPTIONS = { hideAttribution: true } as const

export function DagCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <DagCanvasInner {...props} />
    </ReactFlowProvider>
  )
}

function DagCanvasInner({ steps, selection, onSelect, onDropStepKind, nodePositions, onNodeMove, liveStatus }: Props) {
  const { nodes: laidOutNodes, edges } = useMemo(() => {
    const graph = buildGraph(steps, selection, liveStatus)
    return {
      nodes: autoLayout(graph.nodes, graph.edges, { direction: 'TB', positions: nodePositions }),
      edges: graph.edges,
    }
  }, [steps, selection, nodePositions, liveStatus])

  // Live drag-preview node. While the user drags a palette chip over the
  // canvas, we render a ghost step at the cursor so they see WHAT they're
  // about to drop and WHERE. Cleared on drop / dragLeave.
  const [preview, setPreview] = useState<{ kind: StepKind; position: { x: number; y: number } } | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const { screenToFlowPosition } = useReactFlow()

  // Merge the preview node (if any) into the React Flow nodes array. The
  // preview is non-interactive (pointer-events:none + draggable:false +
  // selectable:false) so it can't be clicked or grabbed; it exists purely
  // to give the user a target.
  const nodes = useMemo<Node<StepNodeData>[]>(() => {
    if (!preview) return laidOutNodes
    const ghost: Node<StepNodeData> = {
      id: PREVIEW_NODE_ID,
      type: 'step',
      position: preview.position,
      data: {
        step: { id: '__preview__', kind: preview.kind },
        isSelected: false,
        isPreview: true,
      },
      draggable: false,
      selectable: false,
      focusable: false,
    }
    return [...laidOutNodes, ghost]
  }, [laidOutNodes, preview])

  // React Flow's StoreUpdater re-syncs its internal store (setNodes/setEdges)
  // EVERY time the `nodes`/`edges` PROP reference changes. If an upstream prop
  // (steps / liveStatus, sourced from a polling/WS hook) arrives as a
  // new-but-equal reference, the derived arrays churn identity each render and
  // React Flow loops itself to "Maximum update depth exceeded". Pin the refs to
  // CONTENT — the prop changes only when the graph MEANINGFULLY changes, never
  // on a bare re-render — so the StoreUpdater's `prop !== previous` check stops
  // re-firing. (Keys are cheap string joins over the node/edge fields React Flow
  // actually renders.)
  const nodesKey = nodes
    .map((n) => {
      const d = n.data as StepNodeData
      return `${n.id}@${Math.round(n.position.x)},${Math.round(n.position.y)}:${d.status ?? ''}:${d.isSelected ? 1 : 0}:${d.isPreview ? 1 : 0}`
    })
    .join('|')
  const edgesKey = edges.map((e) => `${e.id}:${typeof e.label === 'string' ? e.label : ''}`).join('|')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableNodes = useMemo(() => nodes, [nodesKey])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableEdges = useMemo(() => edges, [edgesKey])

  // Click the empty canvas → deselect. React Flow forwards a `pane` click
  // via onPaneClick. Stable refs across re-renders: `onNodeDragStop` is one of
  // React Flow's StoreUpdater-tracked props (see fitViewOptions note above), so
  // a fresh inline handler each render churns its store; onPaneClick/onNodeClick
  // are kept stable too to avoid needless re-renders of the Pane/Nodes.
  const onPaneClick = useCallback(() => onSelect(null), [onSelect])
  const onNodeClick = useCallback<NodeMouseHandler>((event, node) => {
    if (node.id === PREVIEW_NODE_ID) return
    // Cmd/Ctrl/Shift+click → toggle membership instead of replace.
    const additive = event.metaKey || event.ctrlKey || event.shiftKey
    onSelect(node.id, additive)
  }, [onSelect])
  const onNodeDragStop = useCallback(
    (_e: React.MouseEvent, node: Node<StepNodeData>) => onNodeMove?.(node.id, node.position),
    [onNodeMove],
  )

  // Drag-and-drop: the palette sets STEP_KIND_DRAG_MIME on dragstart; here we
  // mark drops as 'copy', update the preview position on every onDragOver
  // (fires continuously as the cursor moves), and on drop convert screen
  // coords → flow coords so the new node lands where the cursor was.
  const onDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!onDropStepKind) return
    if (!e.dataTransfer.types.includes(STEP_KIND_DRAG_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    // dataTransfer.getData() returns '' during dragOver per HTML5 spec
    // (security). Use the module-level ref the palette sets on dragStart.
    const kind = getCurrentDragKind()
    if (!kind) return
    const flow = screenToFlowPosition({ x: e.clientX, y: e.clientY })
    setPreview((prev) => {
      // Skip re-render if nothing meaningfully changed (avoid 60fps churn).
      if (prev && prev.kind === kind && prev.position.x === flow.x && prev.position.y === flow.y) {
        return prev
      }
      return { kind, position: flow }
    })
  }, [onDropStepKind, screenToFlowPosition])

  const onDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    // Only clear when the cursor actually leaves the canvas container —
    // dragLeave fires when transitioning between child elements too.
    // Cast via globalThis.Node because `Node` is also a React Flow type in
    // this module's import scope.
    const target = e.relatedTarget as globalThis.Node | null
    if (target && e.currentTarget.contains(target)) return
    setPreview(null)
  }, [])

  const onDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    setPreview(null)
    if (!onDropStepKind) return
    // getData() IS readable on drop (the security restriction only applies
    // during drag). Fall back to the module-level ref as a belt-and-braces.
    const raw = e.dataTransfer.getData(STEP_KIND_DRAG_MIME) || getCurrentDragKind() || ''
    if (!raw) return
    if (!STEP_KIND_ORDER.includes(raw as StepKind)) return
    e.preventDefault()
    const position = screenToFlowPosition({ x: e.clientX, y: e.clientY })
    onDropStepKind(raw as StepKind, position)
  }, [onDropStepKind, screenToFlowPosition])

  return (
    <div
      ref={containerRef}
      role="application"
      aria-label="Workflow DAG canvas"
      className="h-full w-full"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <ReactFlow
        nodes={stableNodes}
        edges={stableEdges}
        nodeTypes={NODE_TYPES}
        // Dark theme for the built-in chrome (Controls zoom buttons, MiniMap) — the
        // app is dark-only, so the library's light defaults rendered the zoom controls
        // white. React Flow v12 reads colorMode and applies its dark stylesheet.
        colorMode="dark"
        fitView
        fitViewOptions={FIT_VIEW_OPTIONS}
        onPaneClick={onPaneClick}
        onNodeClick={onNodeClick}
        onNodeDragStop={onNodeDragStop}
        proOptions={PRO_OPTIONS}
        nodesConnectable={false}
        edgesFocusable={false}
      >
        <Background gap={24} size={1} />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          ariaLabel="Workflow mini-map"
          nodeStrokeWidth={2}
          nodeColor={(node) => {
            const data = node.data as StepNodeData | undefined
            if (!data?.step) return 'var(--color-muted)'
            // T5: route status colors through Tier-2 tokens so the mini-map
            // follows the brand under both dark and light modes (no token in
            // CSSOM lookup needed — react-flow passes the string straight to SVG).
            if (data.status === 'failed') return 'var(--negative)'
            if (data.status === 'success') return 'var(--positive)'
            if (data.status === 'running') return 'var(--warning-color)'
            return STEP_KIND_META[data.step.kind as keyof typeof STEP_KIND_META]?.accent ?? 'var(--brand)'
          }}
          maskColor="var(--overlay)"
          style={{
            backgroundColor: 'var(--color-card)',
            border: '1px solid var(--color-border)',
            borderRadius: 8,
          }}
        />
      </ReactFlow>
    </div>
  )
}
