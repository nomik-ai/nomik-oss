'use strict';

/**
 * Oracle pure helpers — projections + envelope builders used by the
 * `query_oracle`, `connector_list`, `agent_describe` MCP tools and the
 * `loadConnectorCatalog` boot routine. Extracted as a plain-JS module (matches
 * widgets.js + connectors-registry.js conventions) so the logic is testable
 * without booting NATS or the full AgentMCPServer class.
 *
 * Coupled to docs/specs/AGENT-RUNTIME/ORACLE_AGENT-AS-ORACLE.md D-WARD-1..7.
 */

// ── kind → eager-tool mirror (D-WARD-1) ───────────────────────────────────────
//
// Canonical source: agent-runtime/agent-worker/src/tools/toolPlane.ts.
// Replicated here in plain JS because mcp-agent-server is outside the pnpm
// workspace and can't import TS. The agent-worker test
// `test:toolplane-mirror-sync` hashes both sets and fails CI if they drift.
// ORACLE-UNIFICATION P1 (2026-06-03): TIER_EAGER → KIND_EAGER, ORACLE_AGENT → ORACLE,
// FLEET → SPECIALIST. ORACLE-UNIFICATION P3 (2026-06-03): values 'oracle'|'fleet'
// → 'oracle'|'specialist'. agent-worker registry heartbeat dual-writes both
// `tier` (legacy) + `kind` (new) — `projectAgentDescription` reads `kind` first.

const KIND_EAGER = Object.freeze({
  ALWAYS: Object.freeze([
    'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep',
    'Bash', 'BashOutput', 'KillShell', 'TaskCreate', 'TaskUpdate', 'Agent',
    'tool_search', 'web_search', 'web_fetch',
  ]),
  // S5 — goal_list eager so agents reach the goal surface (mirror of eagerPolicy.ts HOT_COLLAB).
  // Comment-free inside the brackets — the mirror gate parses it.
  HOT_COLLAB: Object.freeze([
    'send_message', 'say', 'read_channel', 'read_thread', 'agent_list',
    'board_task_claim', 'board_task_create', 'board_task_update', 'approval_request',
    'memory_search', 'knowledge_search', 'memory_record', 'goal_list',
  ]),
  SPECIALIST: Object.freeze(['query_oracle', 'app_serve']),
  // Phase 15 — `ask_user` is Oracle-only (D-ASK-5). widget_post (2026-06-13) — structured-data
  // surfacing, eager so "post a table/dashboard" reaches it instead of inline prose. Mirrors toolPlane.ts ORACLE_EAGER.
  ORACLE: Object.freeze(['connector_suggest', 'connector_list', 'agent_describe', 'channel_list', 'ask_user', 'widget_post']),
  // Mirror of eagerPolicy.ts BROWSER_EAGER — the real-browser entry-points, eager for EVERY kind.
  BROWSER: Object.freeze(['browser_navigate', 'browser_read_page']),
});

function computeKindEagerNames(kind) {
  const out = new Set([...KIND_EAGER.ALWAYS, ...KIND_EAGER.HOT_COLLAB, ...KIND_EAGER.BROWSER]);
  const extra = kind === 'oracle' ? KIND_EAGER.ORACLE : KIND_EAGER.SPECIALIST;
  for (const n of extra) out.add(n);
  return out;
}

// ── connector-catalog projection (D-WARD-3) ──────────────────────────────────

/** Project workspaces-api's /connectors/catalog response into the runtime
 *  cache shape — Map<kind, {kind, displayName, defaultMode, authModes, inbound,
 *  binding}>. Defensive against missing fields (the workspaces-api contract
 *  guarantees `kind` + `displayName`; defaultMode falls back to the first
 *  authMode entry, then to 'oauth').
 *
 *  Phase 1 (2026-05-31) — the upstream `configured` field is INTENTIONALLY
 *  dropped from the projection. It means "the deployment has OAuth env vars
 *  set" (an infra/operator concern) — but the agent surface confused it for
 *  "the workspace is bound to this connector", causing the Oracle to hallucinate
 *  active integrations. Connection truth lives in `binding.status` (joined
 *  from the workspace's /connectors bindings — second argument).
 *
 *  `bindings` is the optional /connectors response (workspace bindings).
 *  When supplied, each catalog entry gets `binding: { status, authMode,
 *  connectedAt, lastUsedAt } | null` — null when the workspace has no
 *  binding for that kind. Pass `undefined` to skip the join (cache will mark
 *  every entry as `binding: null`). */
function projectCatalog(connectors, bindings) {
  const out = new Map();
  if (!Array.isArray(connectors)) return out;
  // Index bindings by kind for O(1) lookup during the catalog walk. Defensive
  // on missing/non-array; the join silently degrades to "no bindings known".
  const byKind = new Map();
  if (Array.isArray(bindings)) {
    for (const b of bindings) {
      if (!b || typeof b.kind !== 'string') continue;
      // Last-write-wins on duplicate kinds — workspace_id+kind+auth_mode is the
      // upstream uniqueness key, so multiple bindings of the same kind are
      // legitimate (e.g. oauth + google_dwd both active). We surface the most
      // recently active one, prioritizing `active` status over others.
      const existing = byKind.get(b.kind);
      const next = {
        // The binding id is load-bearing: connector_revoke needs `binding.id`. It was dropped
        // here, so connector_list surfaced a binding with no id and the agent passed the kind
        // ("stripe") → revoke-request 500 (INC-2026-06-13-connector-revoke-500-and-no-binding-id).
        id: b.id ?? b.bindingId ?? null,
        status: String(b.status || 'unknown'),
        authMode: b.auth_mode ?? b.authMode ?? null,
        connectedAt: b.created_at ?? b.createdAt ?? null,
        lastUsedAt: b.last_used_at ?? b.lastUsedAt ?? null,
      };
      if (!existing || (next.status === 'active' && existing.status !== 'active')) {
        byKind.set(b.kind, next);
      }
    }
  }
  for (const c of connectors) {
    if (!c || typeof c.kind !== 'string') continue;
    const authModes = Array.isArray(c.authModes) ? c.authModes : [];
    const defaultMode = authModes.length > 0 ? authModes[0] : 'oauth';
    // Phase 3 (Connector Plane, 2026-05-31) — `capabilities` (intent tags) + `aliases`
    // (user-friendly synonyms) ride on every catalog row. Source: workspaces-api's
    // capabilities.ts module; the projection layer keeps them as plain string arrays
    // (defensive — never assume order or non-emptiness).
    const capabilities = Array.isArray(c.capabilities) ? c.capabilities.map(String) : [];
    const aliases = Array.isArray(c.aliases) ? c.aliases.map(String) : [];
    // CONNECTOR-PLANE-V2 §5 — capability synonyms flattened by the workspaces-api source.
    // Defensive: missing/non-array → empty list (degrades to the v1 alias+capability ranker).
    const synonyms = Array.isArray(c.synonyms) ? c.synonyms.map(String) : [];
    out.set(c.kind, {
      kind: c.kind,
      displayName: String(c.displayName || c.kind),
      defaultMode,
      authModes,
      inbound: c.inbound === true,
      capabilities,
      aliases,
      synonyms,
      binding: byKind.get(c.kind) || null,
    });
  }
  return out;
}

/** Alias resolver — input is the (possibly-aliased) kind string the model passed;
 *  the cached catalog has each connector's `aliases` array. Returns the canonical
 *  kind (`{kind, resolvedFromAlias}`) or null if the input is neither a canonical
 *  kind nor a known alias. `resolvedFromAlias` is set when an alias was used so
 *  the caller can surface a transparent hint to the operator.
 *
 *  Pure projection — server-side resolution lives in workspaces-api/capabilities.ts
 *  but this MCP-side helper avoids a network round-trip for the common case (the
 *  catalog is already cached locally). */
function resolveAliasInCatalog(input, catalog) {
  const norm = String(input || '').trim().toLowerCase();
  if (!norm) return null;
  if (catalog.has(norm)) return { kind: norm, resolvedFromAlias: null };
  for (const [kind, meta] of catalog) {
    if (Array.isArray(meta.aliases) && meta.aliases.includes(norm)) {
      return { kind, resolvedFromAlias: norm };
    }
  }
  return null;
}

/**
 * CONNECTOR-PLANE — the structured `[connector_not_bound]` pre-dispatch envelope (pure; unit-testable
 * without booting the server). TWO tool-name shapes can invoke an UNBOUND connector kind, and both must
 * resolve to the SAME signal so the host's connect-card surface (agent-engine asTools) fires
 * deterministically instead of the agent dead-ending:
 *   (a) dotted `<kind>.<action>` — the vestigial V1 per-action tool; a model can fabricate one from a
 *       prior turn or training even though it's no longer listed.
 *   (b) umbrella `<kind>_action` — the V2 dispatch tool. The umbrella is ONLY registered for ACTIVE
 *       kinds (connectors-registry hot-load filters `?status=active`), so a call naming an unbound — or
 *       unknown-but-aliased — kind would otherwise fall through to a bare `Unknown tool: <kind>_action`
 *       with NO remediation. This is the COMMON real-world path (the model reaches for a capability the
 *       workspace hasn't connected); routing it through the same envelope is the point of this helper.
 *
 * Returns null (→ let normal dispatch proceed) when the name isn't a connector-invocation shape, the
 * catalog hasn't loaded, the kind isn't in the catalog even after alias resolution (caller's existing
 * unknown-tool path handles it), or the kind IS active (dispatch the real tool).
 *
 * @param {string} name     the tool name the model called
 * @param {any}    args     raw tool args (the umbrella carries the specific action in `args.action`)
 * @param {Map}    catalog  the projected connector catalog (kind → meta, with inline `binding`)
 * @returns {{content: Array, structuredContent: object, isError: true} | null}
 */
function connectorNotBoundEnvelope(name, args, catalog) {
  if (typeof name !== 'string' || !catalog || catalog.size === 0) return null;
  let kind;
  let action = null;
  if (name.includes('.')) {
    const [k, a] = name.split('.', 2);
    kind = k;
    action = a || null;
  } else if (name.endsWith('_action')) {
    // Umbrella form. The specific action rides in args, not the tool name.
    kind = name.slice(0, -'_action'.length);
    action = args && typeof args.action === 'string' && args.action ? args.action : null;
  } else {
    return null; // not a connector-invocation shape — static tools own their own auth/state
  }
  if (!kind) return null;
  let meta = catalog.get(kind);
  if (!meta) {
    // The name may carry an alias (e.g. `gmail_action` → google_workspace). Resolve before giving up so
    // a hallucinated alias still yields the right connect card rather than a dead "Unknown tool".
    const resolved = resolveAliasInCatalog(kind, catalog);
    if (!resolved) return null; // truly unknown kind — fall through to the caller's unknown-tool path
    kind = resolved.kind;
    meta = catalog.get(kind);
  }
  if (!meta) return null;
  if (meta.binding && meta.binding.status === 'active') return null; // bound + ready → dispatch normally

  const bindingNote = meta.binding ? `binding.status="${meta.binding.status}"` : 'no binding';
  const actionNote = action ? ` (action "${action}")` : '';
  // The text is the FALLBACK instruction the model reads when the host did NOT surface the card itself
  // (autonomous turn / catalog cold). On a successful host surface, agent-engine asTools REPLACES this
  // with a "card already up, do not re-emit" note — so keep the explicit connector_suggest instruction.
  const text = `[connector_not_bound] ${kind}${actionNote} is not active in this workspace (${bindingNote}). ` +
    `Call connector_suggest({kind:"${kind}", reason:"<one-liner the operator sees>", channelId:"<their channel>"}) ` +
    `to surface the connect card; do NOT retry until connector_list[i].binding.status === "active".`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      code: 'connector_not_bound',
      tool: name,
      kind,
      action,
      bindingStatus: (meta.binding && meta.binding.status) || null,
      remediation: { tool: 'connector_suggest', args: { kind } },
    },
    isError: true,
  };
}

/** Filter the cached catalog by case-insensitive substring on kind or
 *  displayName. Empty filter returns everything. Used by connector_list. */
function filterCatalog(catalog, filter) {
  const raw = Array.from(catalog.values());
  if (!filter || typeof filter !== 'string') return raw;
  const f = filter.trim().toLowerCase();
  if (!f) return raw;
  return raw.filter((c) => c.kind.toLowerCase().includes(f) || c.displayName.toLowerCase().includes(f));
}

// ── query_oracle envelope (D-WARD-2) ───────────────────────────────────────────

const QUERY_ORACLE_TOPICS = Object.freeze(['capability', 'connector', 'agent', 'workflow']);

/** Validate + build the structured envelope sent on Oracle's inbox. Returns
 *  `{ok: true, message}` on success, `{ok: false, error}` otherwise. The
 *  envelope is human-readable (Oracle's prompt parses the `[query_oracle]`
 *  prefix + topic tag) with a JSON tail for structured branching. */
function buildQueryOracleMessage({ question, topic, askerAgentId, askerAlias, askerChannelId }) {
  const q = String(question || '').trim();
  const t = String(topic || '').trim();
  if (!q) return { ok: false, error: 'query_oracle requires `question` — one or two sentences in your own words.' };
  if (!QUERY_ORACLE_TOPICS.includes(t)) {
    return { ok: false, error: `query_oracle requires \`topic\` ∈ {${QUERY_ORACLE_TOPICS.join(', ')}}.` };
  }
  const envelope = { topic: t, question: q, askerAgentId, askerAlias, askerChannelId };
  const message = `[query_oracle] @${askerAlias} (topic: ${t}): ${q}\n\n` +
    `<!-- envelope: ${JSON.stringify(envelope)} -->`;
  return { ok: true, message, envelope };
}

// ── agent_describe projection (D-WARD-1) ─────────────────────────────────────

/** Join an AGENT_REGISTRY entry (persona + tier from the KV bucket) with the
 *  tier→eager projection so the Oracle can answer "what tools does <peer> have?"
 *  from data. Returns null when the entry is missing.
 *
 *  `allRegisteredTools` is the FULL surface Oracle's own mcp-agent-server has
 *  registered (static + dynamic connector tools). Every agent in a workspace
 *  rides the same MCP image so the peer's surface == Oracle's surface; the
 *  ONLY difference is the eager projection (tier-driven). Pass it in so this
 *  helper stays pure; caller threads `this.getToolsList()` or equivalent. */
function projectAgentDescription(agentId, registryEntry, aliasOf, allRegisteredTools) {
  if (!registryEntry) return null;
  // ORACLE-UNIFICATION (2026-06-03 — §5 P3+P4): canonical `kind` only. The P3 legacy-tier shim was
  // dropped in P4 because the agent-worker registry heartbeat no longer writes the legacy field.
  const kind = registryEntry.kind === 'oracle' ? 'oracle' : 'specialist';
  const eager = computeKindEagerNames(kind);
  const allList = Array.isArray(allRegisteredTools) ? allRegisteredTools : [];
  const eagerTools = allList.filter((n) => eager.has(n)).sort();
  // Deferred tools are everything ELSE the peer has access to via Tool Search.
  // Sorted + deduped so the JSON output is stable across calls (cacheable).
  const deferredTools = Array.from(new Set(allList.filter((n) => !eager.has(n)))).sort();
  return {
    id: agentId,
    alias: (aliasOf && aliasOf(agentId)) || agentId.slice(0, 8),
    kind,
    status: registryEntry.standby ? 'standby' : 'active',
    persona: registryEntry.persona || null,
    eagerTools,
    deferredTools,
  };
}

// ── oracle delivery target (INC-2026-06-11) ──────────────────────────────────
/** The workspace's oracle (Nomik) agent id from the peer registry — the entry whose `kind` is the
 *  schema-canonical 'oracle' discriminator (mig 020, surfaced by the agent-worker registry
 *  heartbeat). query_oracle MUST deliver HERE: post-ORACLE-UNIFICATION (2026-06-03) the oracle is a
 *  real agent id (alias 'Nomik'), NOT the literal 'oracle' subject — publishInbox targets
 *  `inbox.<to>` verbatim and the oracle worker consumes `inbox.<its-id>`, so targeting 'oracle'
 *  lands on a dead subject that never wakes it. Returns undefined when no oracle is registered (the
 *  caller falls back, never silently relying on the dead literal). Pure: (registry Map) → id. */
function resolveOracleTarget(peerRegistry) {
  if (!peerRegistry || typeof peerRegistry[Symbol.iterator] !== 'function') return undefined;
  for (const [id, rec] of peerRegistry) if (rec && rec.kind === 'oracle') return id;
  return undefined;
}

module.exports = {
  KIND_EAGER,
  resolveOracleTarget,
  computeKindEagerNames,
  projectCatalog,
  filterCatalog,
  resolveAliasInCatalog,
  connectorNotBoundEnvelope,
  QUERY_ORACLE_TOPICS,
  buildQueryOracleMessage,
  projectAgentDescription,
};
