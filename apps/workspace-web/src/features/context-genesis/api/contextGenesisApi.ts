// Context Genesis (B2) — the read API. Three workspace-scoped endpoints, never the raw graph:
//   · project()       → the FROZEN awareness lens (docs/specs/CONTEXT-PROJECTION-API.md)
//   · listContexts()  → the Context Manager partition list (C0) — world colouring + confirm
//   · context lifecycle verbs (confirm/merge/split/archive) for G5a
//
// The SSE sweep (GET …/context/sweep) is consumed directly via fetch in useSweepStream (EventSource
// can't carry the session, and the global authed-fetch shim already owns refresh) — not through this
// axios-shaped client. Reads ride the httpOnly cookie; workspaces-api routes are path-param scoped.

import { workspaceApiClient } from '@/shared/api/client'
import type { ProjectedView, ProjectionScope, ContextRow, NeedsYouList, NeedsYouSnapshot, Dossier, Provider, OverdueInvoice, ChaseResult, ContextGrantRow, AccessLogEntry } from '../lib/types'

const base = (wsId: string): string => `/v1/workspaces/${encodeURIComponent(wsId)}/context`

export const contextGenesisApi = {
  /** The single awareness read (F3). All params optional; omit for full granted breadth. */
  async project(wsId: string, scope: ProjectionScope = {}, signal?: AbortSignal): Promise<ProjectedView> {
    const params: Record<string, unknown> = {}
    if (scope.contexts?.length) params.contexts = scope.contexts.join(',')
    if (scope.topicRecordId) params.topic = scope.topicRecordId
    if (scope.depth) params.depth = scope.depth
    if (scope.sensitivity) params.sensitivity = scope.sensitivity
    if (scope.temporal) params.temporal = scope.temporal
    const res = await workspaceApiClient.get<{ data: ProjectedView }>(`${base(wsId)}/project`, { params, signal })
    return res.data.data
  },

  /** The Context Manager list (C0) — proposed + active contexts for this owner's worlds. */
  async listContexts(wsId: string, signal?: AbortSignal): Promise<ContextRow[]> {
    const res = await workspaceApiClient.get<{ data: { contexts: ContextRow[] } }>(`${base(wsId)}/contexts`, { signal })
    return res.data.data.contexts ?? []
  },

  /** G5a — owner confirms a proposed context (proposed → active). */
  async confirmContext(wsId: string, contextId: string): Promise<ContextRow> {
    const res = await workspaceApiClient.patch<{ data: ContextRow }>(
      `${base(wsId)}/contexts/${encodeURIComponent(contextId)}`, { status: 'active' },
    )
    return res.data.data
  },

  /** G5a — merge a context into a survivor (e.g. "Household into Personal"). The controller reads
   *  the source from the path (:contextId) and the survivor from `targetId` in the body. */
  async mergeContext(wsId: string, contextId: string, intoContextId: string): Promise<void> {
    await workspaceApiClient.post(`${base(wsId)}/contexts/${encodeURIComponent(contextId)}/merge`, { targetId: intoContextId })
  },

  /** G5a — archive a dormant context (e.g. "Datlas"). */
  async archiveContext(wsId: string, contextId: string): Promise<void> {
    await workspaceApiClient.post(`${base(wsId)}/contexts/${encodeURIComponent(contextId)}/archive`, {})
  },

  /** G7 — the ranked needs-you list (human reach-ins outrank automated noise). */
  async needsYou(wsId: string, signal?: AbortSignal): Promise<NeedsYouList> {
    const res = await workspaceApiClient.get<{ data: NeedsYouList }>(`${base(wsId)}/needs-you`, { signal })
    return res.data.data
  },

  /** B+C — the engagement dossier for a context: the group's inside (people+roles, money, deadlines, the
   *  model "where it stands + next move"). Built on the clamped projection; member-gated. */
  async dossier(wsId: string, contextId: string, signal?: AbortSignal): Promise<Dossier> {
    const res = await workspaceApiClient.get<{ data: Dossier }>(`${base(wsId)}/contexts/${encodeURIComponent(contextId)}/dossier`, { signal })
    return res.data.data
  },

  /** D — "who runs your life": the typed + model-enriched org domains (consumer excluded). Member read. */
  async providers(wsId: string, signal?: AbortSignal): Promise<Provider[]> {
    const res = await workspaceApiClient.get<{ data: { providers: Provider[] } }>(`${base(wsId)}/providers`, { signal })
    return res.data.data.providers
  },

  /** D/RD2 — the owner blesses a provider's verdict (its domain becomes the LEARNED lexicon) or rejects it.
   *  Confirm/dismiss operate on the domain-type row the enrichment rides; owner-gated. */
  async confirmProvider(wsId: string, domain: string): Promise<void> {
    await workspaceApiClient.post(`${base(wsId)}/domains/${encodeURIComponent(domain)}/confirm`)
  },
  async dismissProvider(wsId: string, domain: string): Promise<void> {
    await workspaceApiClient.post(`${base(wsId)}/domains/${encodeURIComponent(domain)}/dismiss`)
  },

  /** P3/H — the owner confirms an address is their own side (household), so it's never the counterpart.
   *  The correction for a spouse the structural ≥2-token rule misses; applied on the next read. */
  async addHousehold(wsId: string, email: string): Promise<void> {
    await workspaceApiClient.post(`${base(wsId)}/household`, { email })
  },

  /** G7/P3 — the read-cache the last sweep persisted: the ranked needs-you with their fresh frontier
   *  comprehensions (who-is-who, matter, money, deadlines, evidence) + the money rollup. Instant + durable. */
  async needsYouSnapshot(wsId: string, signal?: AbortSignal): Promise<NeedsYouSnapshot> {
    const res = await workspaceApiClient.get<{ data: NeedsYouSnapshot }>(`${base(wsId)}/needs-you/snapshot`, { signal })
    return res.data.data
  },

  /** G7 — the ONE gated win: propose the overdue-invoice chase. Returns a pending approval (the human
   *  approves it before anything sends), or a blocked reason (§10.4-a / gate deny). Never auto-sends. */
  async chaseInvoice(wsId: string, invoice: OverdueInvoice, ownerName?: string): Promise<ChaseResult> {
    const res = await workspaceApiClient.post<{ data: ChaseResult }>(`${base(wsId)}/needs-you/chase`, { invoice, ownerName })
    return res.data.data
  },

  /** G5b/CM4 — the connect-more flywheel: a tool was connected → enrich its context (a grows delta). */
  async connectMore(wsId: string, contextId: string, connectorKind: string): Promise<{ enriched: boolean }> {
    const res = await workspaceApiClient.post<{ data: { enriched: boolean } }>(`${base(wsId)}/connect-more`, { contextId, connectorKind })
    return res.data.data
  },

  /** CM5 — the live grant ledger (who is aware of / acts within which contexts). */
  async listGrants(wsId: string, signal?: AbortSignal): Promise<ContextGrantRow[]> {
    const res = await workspaceApiClient.get<{ data: { grants: ContextGrantRow[] } }>(`${base(wsId)}/grants`, { signal })
    return res.data.data.grants ?? []
  },

  /** CM5 — revoke a grant (instant; quarantines knowledge derived under it, §10.4-b). */
  async revokeGrant(wsId: string, grantId: string): Promise<void> {
    await workspaceApiClient.post(`${base(wsId)}/grants/${encodeURIComponent(grantId)}/revoke`, {})
  },

  /** CM7 — the projection access log (F5). Reuses the owner-gated audit read filtered to context.project;
   *  returns the entries + a principal-id→name map. A 403 (non-owner) surfaces as an axios error. */
  async accessLog(wsId: string, signal?: AbortSignal): Promise<{ entries: AccessLogEntry[]; principals: Record<string, string> }> {
    const res = await workspaceApiClient.get<{ data: { entries: AccessLogEntry[]; principals: Record<string, string> } }>(
      `/v1/workspaces/${encodeURIComponent(wsId)}/audit`, { params: { primitive: 'context.project', limit: 50 }, signal },
    )
    return res.data.data
  },
}
