// 🔵 APPLICATION LAYER — F3/F4 Context Model: project(graph, scope) — the SINGLE read path (DC8).
//
// EVERY agent's awareness is this call. It is:
//   • FAIL-CLOSED (§10.1 F3) — no scope → nothing; a granted context that doesn't survive the
//     sensitivity/§10.4-a clamp is simply absent; a topic outside the visible contexts yields the
//     empty view (an agent can't even see a topic it wasn't granted).
//   • GRAPH-WALK-CLAMPED (§10.1 F3) — when a topic anchors the read, the spotlight expands hop by
//     hop over the edges, and EVERY hop re-checks the neighbour's context membership. An edge to a
//     record outside the visible contexts is dropped (it never even reveals the neighbour exists —
//     the metadata side-channel, §10.3). The walk re-checks membership at every hop, never once.
//   • GRADED on the five dials (§4.2) — breadth (visible contexts) · depth (coarse→facts) ·
//     sensitivity ceiling · temporal (current/history) · [action coupling lives at the gate, F5/F6].
//   • F4 — Knowledge/Memory recall comes THROUGH here, clamped to the visible contexts (no laundering).
//
// The raw graph is read ONLY through the injected ProjectionReader (the no-raw-graph-access gate).

import type { Logger } from 'winston';
import {
  deriveScope, emptyView, depthAtLeast,
  type ProjectInput, type ProjectedView, type ProjectedEntity, type ProjectedEdge, type ResolvedScope,
} from '../domain/projection';
import type { ProjectionReader, RawEdge } from './ProjectionReader';

const WALK_MAX_RADIUS = 4;    // bound the spotlight's reach (a topic sub-graph, not the whole world)
const WALK_MAX_NODES = 2000;  // bound the breadth too — a dense node must not explode the frontier
const ENTITY_LIMIT = 500;

export class ProjectContext {
  constructor(private readonly reader: ProjectionReader, private readonly logger?: Logger) {}

  /** The one read. Returns the clamped view a given scope is allowed and meant to see right now. */
  async project(input: ProjectInput): Promise<ProjectedView> {
    const scope = deriveScope(input);

    // FAIL-CLOSED #1 — no grant, no awareness (DC8 / RD4: a fresh agent earns it).
    if (scope.contexts.length === 0) return emptyView(scope);

    // Breadth clamp — only granted contexts that exist + clear the sensitivity ceiling + the
    // §10.4-a owner-only floor are VISIBLE; the rest are dropped (recorded for legibility).
    const visible = await this.reader.resolveVisibleContexts(scope.contexts, scope.sensitivityCeiling, scope.excludeOwnerOnly, scope.includeProposed);
    const visibleSet = new Set(visible);
    const contextsDropped = scope.contexts.filter((c) => !visibleSet.has(c));

    // FAIL-CLOSED #2 — every granted context was clamped away → nothing.
    if (visible.length === 0) return emptyView(scope, contextsDropped);

    let edges: ProjectedEdge[] = [];
    let entities: ProjectedEntity[] = [];
    let hopsClamped = 0;

    if (scope.topicRecordId) {
      // WALK-CLAMPED read — the spotlight starts at the topic and expands, re-checking membership
      // at every hop. A topic outside the visible contexts is itself out of scope → fail-closed.
      const topicCtx = await this.reader.contextsOf([scope.topicRecordId], visible);
      if ((topicCtx.get(scope.topicRecordId) ?? []).length === 0) return emptyView(scope, contextsDropped);
      const walk = await this.walkClamped(scope.topicRecordId, visible, scope);
      hopsClamped = walk.hopsClamped;
      if (depthAtLeast(scope.depth, 'items')) edges = walk.edges.map((e) => this.clampEdgeDepth(e, scope));
      if (depthAtLeast(scope.depth, 'entities')) entities = await this.reader.entitiesForRecords([...walk.visited], visible);
    } else {
      // BREADTH read — all entities/edges in the visible contexts.
      if (depthAtLeast(scope.depth, 'entities')) entities = await this.reader.entitiesInContexts(visible, ENTITY_LIMIT);
      if (depthAtLeast(scope.depth, 'items')) {
        const raw = await this.reader.edgesInContexts(visible, scope.temporal, ENTITY_LIMIT);
        edges = raw.map((e) => this.clampEdgeDepth(e, scope));
      }
    }

    // F4 — knowledge/memory recalled THROUGH the projection, clamped to the visible contexts.
    const knowledge = await this.reader.knowledgeInContexts(visible, ENTITY_LIMIT);

    return {
      scope,
      contexts: visible,
      counts: { entities: entities.length, edges: edges.length, knowledge: knowledge.length },
      entities,
      edges,
      knowledge,
      clamp: { contextsDropped, hopsClamped },
    };
  }

  /** Expand from the topic, re-checking context membership at EVERY hop. An edge to a neighbour
   *  outside the visible contexts is dropped (never traversed, never surfaced). */
  private async walkClamped(
    topicRecordId: string, visible: string[], scope: ResolvedScope,
  ): Promise<{ edges: RawEdge[]; visited: Set<string>; hopsClamped: number }> {
    const visited = new Set<string>([topicRecordId]);
    let frontier = [topicRecordId];
    const edges: RawEdge[] = [];
    const seenEdge = new Set<string>();
    let hopsClamped = 0;

    for (let radius = 0; radius < WALK_MAX_RADIUS && frontier.length > 0 && visited.size < WALK_MAX_NODES; radius++) {
      const raw = await this.reader.edgesFrom(frontier, scope.temporal);
      const objIds = [...new Set(raw.map((e) => e.object).filter((o): o is string => !!o))];
      const objCtx = objIds.length ? await this.reader.contextsOf(objIds, visible) : new Map<string, string[]>();
      const next: string[] = [];
      for (const e of raw) {
        if (seenEdge.has(e.id)) continue;
        if (e.object === null) { seenEdge.add(e.id); edges.push(e); continue; } // attribute edge — no neighbour
        const neighbourInScope = (objCtx.get(e.object) ?? []).length > 0;
        if (!neighbourInScope) { hopsClamped++; continue; } // CLAMP — drop the edge, don't traverse, don't reveal
        seenEdge.add(e.id);
        edges.push(e);
        if (!visited.has(e.object) && visited.size < WALK_MAX_NODES) { visited.add(e.object); next.push(e.object); }
      }
      frontier = next;
    }
    return { edges, visited, hopsClamped };
  }

  /** Strip a raw edge to the requested depth — below 'facts', the raw value + provenance are withheld. */
  private clampEdgeDepth(e: RawEdge, scope: ResolvedScope): ProjectedEdge {
    const base: ProjectedEdge = { id: e.id, subject: e.subject, predicate: e.predicate, object: e.object };
    if (depthAtLeast(scope.depth, 'facts')) {
      base.value = e.value;
      base.trust = e.trust;
      base.status = e.status;
      base.confidence = e.confidence;
    }
    return base;
  }
}
