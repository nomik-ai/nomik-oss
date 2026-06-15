// Context Genesis (B2 · G4/G5) — the graph + profile, derived PURELY from the frozen project() read.
//
// project() returns entities ({recordId, objectType, contexts} — NO label), property/relationship
// edges (a name-class fact gives a node its label; the profile is just the value-facts), and the
// visible context ids. This module is the ONLY place the FE turns that read into a picture — there is
// no raw-graph access (the no-raw-graph-access gate enforces that server-side; here we only ever touch
// the ProjectedView shape). The profile is a READ, not a reconciliation (G4): change an edge → it moves.
//
// Pure + deterministic — fixed layout math (no time/randomness), so the graph is stable across renders.

import type {
  ProjectedView, ProjectedEdge, ContextRow, World, Sensitivity,
  GraphNode, GraphLink, GraphModel, ProfileProperty,
} from './types'

const W = 720
const H = 380
const CX = W / 2
const CY = H / 2
const RING = 150
const MAX_NODES = 16

// A node's label projects from the first of these facts on that record (G4: "the profile is a read").
const NAME_PREDICATES = ['display_name', 'name', 'full_name', 'legal_name', 'company_name', 'org_name', 'title', 'label', 'email']
const NAME_SET = new Set(NAME_PREDICATES)
const SENSITIVITY_RANK: Record<Sensitivity, number> = { normal: 0, financial: 1, personal: 2, sensitive: 3 }

export type ContextIndex = Map<string, ContextRow>

export function indexContexts(contexts: ContextRow[]): ContextIndex {
  return new Map(contexts.map((c) => [c.id, c]))
}

/** D1: kind personal|household → personal, the rest → professional. Unknown id → null (uncoloured). */
export function worldOfContext(ctxId: string, idx: ContextIndex): World | null {
  const c = idx.get(ctxId)
  if (!c) return null
  return c.kind === 'personal' || c.kind === 'household' ? 'personal' : 'professional'
}

/** An entity's world = the colouring of its contexts. In BOTH worlds (or neither) ⇒ null (neutral). */
export function worldOfContexts(ctxIds: string[], idx: ContextIndex): World | null {
  let personal = false
  let professional = false
  for (const id of ctxIds) {
    const w = worldOfContext(id, idx)
    if (w === 'personal') personal = true
    else if (w === 'professional') professional = true
  }
  if (personal && !professional) return 'personal'
  if (professional && !personal) return 'professional'
  return null
}

/** The strictest sensitivity over an entity's contexts (drives the §10.4 chips). */
export function sensitivityOfContexts(ctxIds: string[], idx: ContextIndex): Sensitivity {
  let rank = 0
  let out: Sensitivity = 'normal'
  for (const id of ctxIds) {
    const c = idx.get(id)
    if (c && SENSITIVITY_RANK[c.sensitivityDefault] > rank) { rank = SENSITIVITY_RANK[c.sensitivityDefault]; out = c.sensitivityDefault }
  }
  return out
}

/** recordId → its label, projected from a name-class fact (else a humanised objectType + short id). */
export function buildLabelMap(edges: ProjectedEdge[], entities: ProjectedView['entities']): Map<string, string> {
  const labels = new Map<string, string>()
  for (const e of edges) {
    if (e.object === null && e.value && NAME_SET.has(e.predicate.toLowerCase()) && !labels.has(e.subject)) {
      labels.set(e.subject, e.value)
    }
  }
  for (const ent of entities) {
    if (!labels.has(ent.recordId)) labels.set(ent.recordId, fallbackLabel(ent.objectType, ent.recordId))
  }
  return labels
}

function fallbackLabel(objectType: string, recordId: string): string {
  const t = objectType.replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase())
  return `${t} ${recordId.slice(0, 4)}`
}

/** The resolved relationship graph (G4): YOU at centre, personal left, professional right, links real. */
export function buildGraph(view: ProjectedView, idx: ContextIndex): GraphModel & { hidden: number } {
  const labels = buildLabelMap(view.edges, view.entities)
  const relations = view.edges.filter((e) => e.object !== null && e.subject !== e.object)

  // Degree (relationship count) ranks which nodes survive the legibility cap and how big they draw.
  const degree = new Map<string, number>()
  const bump = (id: string): void => { degree.set(id, (degree.get(id) ?? 0) + 1) }
  for (const e of relations) { bump(e.subject); bump(e.object as string) }

  const ranked = [...view.entities].sort(
    (a, b) => (degree.get(b.recordId) ?? 0) - (degree.get(a.recordId) ?? 0) || a.recordId.localeCompare(b.recordId),
  )
  const shown = ranked.slice(0, MAX_NODES)
  const placedIds = new Set(shown.map((e) => e.recordId))

  const personal = shown.filter((e) => worldOfContexts(e.contexts, idx) === 'personal')
  const professional = shown.filter((e) => worldOfContexts(e.contexts, idx) === 'professional')
  const neutral = shown.filter((e) => worldOfContexts(e.contexts, idx) === null)

  const nodes: GraphNode[] = [
    { recordId: '__you__', label: 'You', sublabel: 'this is your world', world: null, x: CX, y: CY, r: 30, isYou: true },
  ]
  // Personal arc opens left (mid 180°), professional arc opens right (mid 0°), neutral splits top/bottom.
  placeArc(personal, Math.PI, nodes, labels, idx, degree, 'personal')
  placeArc(professional, 0, nodes, labels, idx, degree, 'professional')
  placeNeutral(neutral, nodes, labels, idx, degree)

  const links: GraphLink[] = relations
    .filter((e) => placedIds.has(e.subject) && placedIds.has(e.object as string))
    .map((e) => ({
      id: e.id,
      from: e.subject,
      to: e.object as string,
      label: e.predicate.replace(/[_-]+/g, ' '),
      world: worldOfContexts(view.entities.find((x) => x.recordId === e.subject)?.contexts ?? [], idx),
    }))

  return { nodes, links, width: W, height: H, hidden: Math.max(0, view.entities.length - shown.length) }
}

function nodeRadius(recordId: string, degree: Map<string, number>): number {
  return Math.min(26, 16 + (degree.get(recordId) ?? 0) * 2)
}

function placeArc(
  ents: ProjectedView['entities'], mid: number, out: GraphNode[],
  labels: Map<string, string>, idx: ContextIndex, degree: Map<string, number>, world: World,
): void {
  const n = ents.length
  if (n === 0) return
  // Spread across a 160° fan centred on `mid`. Kept under 180° so a personal node never crosses the
  // centre seam into the professional half (cos stays the sign of the world) — the two worlds read clean.
  const span = (Math.PI * 160) / 180
  ents.forEach((e, i) => {
    const t = n === 1 ? 0 : i / (n - 1) - 0.5
    const angle = mid + t * span
    const ring = RING + (i % 2) * 26 // alternate two radii so dense worlds don't overlap labels
    out.push({
      recordId: e.recordId,
      label: labels.get(e.recordId) ?? e.recordId.slice(0, 6),
      sublabel: humanizeType(e.objectType),
      world,
      x: round(CX + Math.cos(angle) * ring),
      y: round(CY + Math.sin(angle) * ring * 0.78),
      r: nodeRadius(e.recordId, degree),
    })
  })
}

function placeNeutral(
  ents: ProjectedView['entities'], out: GraphNode[],
  labels: Map<string, string>, idx: ContextIndex, degree: Map<string, number>,
): void {
  const n = ents.length
  ents.forEach((e, i) => {
    const top = i % 2 === 0
    const k = Math.floor(i / 2)
    out.push({
      recordId: e.recordId,
      label: labels.get(e.recordId) ?? e.recordId.slice(0, 6),
      sublabel: humanizeType(e.objectType),
      world: null,
      x: round(CX + (k - (n / 4)) * 70),
      y: round(top ? CY - RING * 0.82 : CY + RING * 0.82),
      r: nodeRadius(e.recordId, degree),
    })
  })
}

/** The profile (G5) — every value-fact, each carrying world · sensitivity · confidence · trust. */
export function buildProfile(view: ProjectedView, idx: ContextIndex): ProfileProperty[] {
  const entityCtx = new Map(view.entities.map((e) => [e.recordId, e.contexts]))
  const seen = new Set<string>()
  const props: ProfileProperty[] = []
  for (const e of view.edges) {
    if (e.object !== null || !e.value) continue
    if (NAME_SET.has(e.predicate.toLowerCase())) continue // a name fact labels the node; it's not a profile row
    const key = `${e.predicate}=${e.value}`
    if (seen.has(key)) continue
    seen.add(key)
    const ctxs = entityCtx.get(e.subject) ?? []
    props.push({
      id: e.id,
      subjectRecordId: e.subject,
      predicate: e.predicate.replace(/[_-]+/g, ' '),
      value: e.value,
      world: worldOfContexts(ctxs, idx),
      sensitivity: sensitivityOfContexts(ctxs, idx),
      confidence: e.confidence ?? null,
      trust: e.trust,
      status: e.status,
    })
  }
  // Most-salient first: stricter sensitivity, then higher confidence, then stable by predicate.
  return props.sort(
    (a, b) =>
      SENSITIVITY_RANK[b.sensitivity] - SENSITIVITY_RANK[a.sensitivity] ||
      (b.confidence ?? 0) - (a.confidence ?? 0) ||
      a.predicate.localeCompare(b.predicate),
  )
}

function humanizeType(t: string): string {
  return t.replace(/[_-]+/g, ' ')
}
function round(n: number): number {
  return Math.round(n * 100) / 100
}
