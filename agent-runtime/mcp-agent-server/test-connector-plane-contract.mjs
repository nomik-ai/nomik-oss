#!/usr/bin/env node
// Phase 8 (Connector Plane, 2026-05-31) — contract tests that lock the Phase 1–7 invariants.
// Each test names the bug it's regressing against; if you find yourself wanting to relax one,
// re-read the original transcript first (operator: "I don't know how it thinks there is" Gmail
// integration). The whole stack rests on these contracts staying tight.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { z } from 'zod';

import { SCHEMAS } from './src/schemas.ts';
import { projectCatalog, resolveAliasInCatalog, connectorNotBoundEnvelope } from './oracle-tools.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_TS = readFileSync(join(__dirname, 'src/index.ts'), 'utf8');

// ── Phase 1 — `configured` removed from agent surface ──────────────────────

test('Phase 1: catalog projection does not surface `configured` field', () => {
  // The agent-facing projection (mcp-agent-server's listConnectorCatalog) MUST NOT include
  // `configured` on each row — that field is a deployment-OAuth-readiness alias that the
  // agent surface confused for "workspace is bound". The replacement is `binding`.
  const projected = projectCatalog([
    { kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'], configured: true, inbound: false },
  ]);
  const stripe = projected.get('stripe');
  assert.equal(stripe.configured, undefined, 'projectCatalog must not surface `configured` (deployment alias)');
  assert.ok('binding' in stripe, 'projectCatalog must surface `binding` (workspace truth)');
});

test('Phase 1: listConnectorCatalog handler projection drops `configured`, surfaces `binding`', () => {
  // Static-grep the handler source — the loop-body shape is part of the contract.
  // If a future edit re-introduces `configured: c.configured` here, the model will go back to
  // reading the deployment flag as workspace state. Hard-fail.
  const match = INDEX_TS.match(/async listConnectorCatalog\(args\)[\s\S]*?widgetHint: \{ kind: 'card\.list' \}/);
  assert.ok(match, 'listConnectorCatalog handler must exist');
  const handler = match[0];
  assert.ok(!/configured: c\.configured/.test(handler),
    'listConnectorCatalog must not project `configured` onto agent-visible rows');
  assert.ok(/binding: c\.binding/.test(handler),
    'listConnectorCatalog must project `binding` (workspace connection truth)');
});

test('Phase 1: connector_suggest requires channelId at the Zod boundary', () => {
  // The original incident: connector_suggest defaulted channelId to "channel.global", so when
  // Nomik omitted it the widget landed in #general while the operator was reading in a group
  // channel. Schema now rejects missing/empty channelId — the dispatcher's auto-inject (Phase 4)
  // fills it from the active envelope, but it must NOT be silently optional at the boundary.
  const schema = SCHEMAS['connector_suggest'];
  const missing = schema.safeParse({ reason: 'whatever' });
  assert.equal(missing.success, false, 'connector_suggest without channelId must fail validation');
  const empty = schema.safeParse({ reason: 'whatever', channelId: '' });
  assert.equal(empty.success, false, 'connector_suggest with empty channelId must fail validation');
  const ok = schema.safeParse({ reason: 'whatever', channelId: 'channel.foo' });
  assert.equal(ok.success, true);
});

// ── Phase 2 — connector_binding_list deprecation ──────────────────────────

test('Phase 2: connector_binding_list still callable but marked DEPRECATED in description', () => {
  // Back-compat retention is fine; the goal is to stop the model from REACHING for it. The
  // description must say DEPRECATED so a model with weak prior pushes through to connector_list.
  const match = INDEX_TS.match(/name: 'connector_binding_list'[\s\S]{0,1500}?inputSchema/);
  assert.ok(match, 'connector_binding_list registration must exist');
  assert.ok(/DEPRECATED/.test(match[0]), 'connector_binding_list description must contain "DEPRECATED"');
});

// ── Phase 3 — capabilities + aliases ──────────────────────────────────────

test('Phase 3: alias resolution closes the kind:"gmail" → unknown-kind round-trip', () => {
  // The exact bug in the transcript — connector_suggest({kind:"gmail",...}) → "unknown kind".
  // Resolution must turn that into a successful match against google_workspace, with the alias
  // recorded so the operator-visible reason can be annotated.
  const cat = projectCatalog([
    { kind: 'google_workspace', displayName: 'Google Workspace', authModes: ['oauth'], aliases: ['gmail', 'gcal', 'gdrive'] },
  ]);
  const r = resolveAliasInCatalog('gmail', cat);
  assert.ok(r);
  assert.equal(r.kind, 'google_workspace');
  assert.equal(r.resolvedFromAlias, 'gmail');
});

// ── Phase 5 — structured [connector_not_bound] error ──────────────────────

test('Phase 5: callTool preflight has a `[connector_not_bound]` pre-dispatch check', () => {
  // The check sits at the TOP of callTool() so the dynamic-tool dispatch path never returns
  // "Unknown tool" for a known-kind-not-bound case. The model must get a remediation envelope
  // pointing at connector_suggest, not a bare error.
  assert.ok(/preflightNotBound\(/.test(INDEX_TS),
    'callTool must invoke the preflightNotBound helper');
  assert.ok(/connector_not_bound/.test(INDEX_TS),
    'preflight envelope must use the [connector_not_bound] tag');
});

// ── Phase 5b — connectorNotBoundEnvelope behavioral contract (umbrella + dotted forms) ─────────────
// The deterministic connect-card surface (agent-engine asTools) only fires when the SERVER produces a
// `connector_not_bound` structuredContent envelope. Originally that fired ONLY for the vestigial dotted
// `<kind>.<action>` form — but the V2 model dispatches via the `<kind>_action` UMBRELLA, which for an
// unbound kind isn't registered and would otherwise dead-end at "Unknown tool: <kind>_action". These
// lock the umbrella + dotted + alias + active + unknown branches so the signal fires on the REAL path.

const STRIPE_UNBOUND = projectCatalog([{ kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'] }]);
const STRIPE_ACTIVE = projectCatalog(
  [{ kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'] }],
  [{ kind: 'stripe', status: 'active', id: 'bind-1' }],
);
const GWS_UNBOUND = projectCatalog([
  { kind: 'google_workspace', displayName: 'Google Workspace', authModes: ['oauth'], aliases: ['gmail', 'gcal'] },
]);

test('Phase 5b: umbrella `<kind>_action` on an UNBOUND kind → connector_not_bound (the modern path)', () => {
  const env = connectorNotBoundEnvelope('stripe_action', { action: 'list_payouts' }, STRIPE_UNBOUND);
  assert.ok(env, 'umbrella call on an unbound kind must produce the not_bound envelope');
  assert.equal(env.isError, true);
  assert.equal(env.structuredContent.code, 'connector_not_bound');
  assert.equal(env.structuredContent.kind, 'stripe');
  assert.equal(env.structuredContent.action, 'list_payouts', 'umbrella action is lifted from args.action');
  assert.equal(env.structuredContent.remediation.tool, 'connector_suggest');
  assert.equal(env.structuredContent.remediation.args.kind, 'stripe');
});

test('Phase 5b: umbrella `<kind>_action` on an ACTIVE kind → null (dispatch the real umbrella)', () => {
  const env = connectorNotBoundEnvelope('stripe_action', { action: 'list_payouts' }, STRIPE_ACTIVE);
  assert.equal(env, null, 'an active binding must let the umbrella dispatch normally');
});

test('Phase 5b: dotted `<kind>.<action>` on an UNBOUND kind → connector_not_bound (vestigial path kept)', () => {
  const env = connectorNotBoundEnvelope('stripe.list_payouts', {}, STRIPE_UNBOUND);
  assert.ok(env);
  assert.equal(env.structuredContent.kind, 'stripe');
  assert.equal(env.structuredContent.action, 'list_payouts', 'dotted action comes from the name');
});

test('Phase 5b: dotted form on an ACTIVE kind → null', () => {
  assert.equal(connectorNotBoundEnvelope('stripe.list_payouts', {}, STRIPE_ACTIVE), null);
});

test('Phase 5b: aliased umbrella `gmail_action` resolves to google_workspace (no dead "Unknown tool")', () => {
  const env = connectorNotBoundEnvelope('gmail_action', { action: 'send' }, GWS_UNBOUND);
  assert.ok(env, 'a hallucinated alias umbrella must still surface the right connector');
  assert.equal(env.structuredContent.kind, 'google_workspace', 'alias resolved to the canonical kind');
  assert.equal(env.structuredContent.remediation.args.kind, 'google_workspace');
});

test('Phase 5b: unknown `<kind>_action` (not in catalog, no alias) → null (caller hits unknown-tool path)', () => {
  assert.equal(connectorNotBoundEnvelope('florbnax_action', { action: 'x' }, STRIPE_UNBOUND), null);
});

test('Phase 5b: a STATIC tool name (no connector shape) → null', () => {
  assert.equal(connectorNotBoundEnvelope('send_message', { to: 'x' }, STRIPE_UNBOUND), null);
  assert.equal(connectorNotBoundEnvelope('connector_actions', { kind: 'stripe' }, STRIPE_UNBOUND), null,
    '`connector_actions` (plural) must NOT be mistaken for a `<kind>_action` umbrella');
});

test('Phase 5b: cold/empty catalog → null (let the dispatch retry, no false not_bound)', () => {
  assert.equal(connectorNotBoundEnvelope('stripe_action', { action: 'x' }, new Map()), null);
});

// ── Phase 6 — continuation registry wiring ────────────────────────────────

test('Phase 6: oracleSuggestConnector stamps a continuation entry post-delivery', () => {
  assert.ok(/continuationsKv\(/.test(INDEX_TS),
    'continuationsKv accessor must exist');
  assert.ok(/Continuation registered/.test(INDEX_TS),
    'suggest return text must acknowledge the continuation so Nomik knows it will be auto-resumed');
  assert.ok(/startContinuationSubscriber\(/.test(INDEX_TS),
    'start() must wire startContinuationSubscriber');
});

// ── V2 §5 — synonym-enhanced capability_resolve ────────────────────────────

test('capability_resolve: synonym band is wired into the ranker (between alias and substring)', () => {
  // The synonym band MUST score above substring (band 3, +1) and below alias (band 2, +2) —
  // we picked +2.5. If a future edit reorders, the ranker semantics drift and "look up a
  // customer" stops resolving to CRM kinds (the whole reason we added synonyms).
  assert.ok(/score \+= 2\.5;\s*\n\s*hits\.push\(`synonym:/.test(INDEX_TS),
    'resolveCapability must add the synonym band with score +2.5');
  assert.ok(/for \(const syn of \(meta\.synonyms \|\| \[\]\)\)/.test(INDEX_TS),
    'the synonym loop must iterate meta.synonyms (the projected per-row list)');
});

// ── V2 §4 — lazy umbrella registration ─────────────────────────────────────

test('connectors-registry: registers ONE umbrella `<kind>_action` per bound connector, plus eagerActions', () => {
  const REGISTRY_JS = readFileSync(join(__dirname, 'connectors-registry.js'), 'utf8');
  // The handler must emit a single umbrella named `${kind}_action` per DISTINCT kind
  // (CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-1 — by-kind, not per-binding).
  assert.ok(/umbrellaName = `\$\{kind\}_action`/.test(REGISTRY_JS),
    'registerConnectorTools must build a `<kind>_action` umbrella per distinct kind (CONNECTOR-PLANE-V2 §4 + CPB-LIVE-HARDENING D-CPBH-1)');
  // The umbrella tool's input schema must declare an `action` discriminator + `params` payload.
  assert.ok(/properties: \{\s*action: \{/.test(REGISTRY_JS) && /params: \{/.test(REGISTRY_JS),
    'umbrella inputSchema must declare {action, params} so the dispatcher can route by action');
  // Eager allowlist branch: per-eager action must register its own top-level tool.
  assert.ok(/eagerActions = Array\.isArray\(connector\.eagerActions\) \? connector\.eagerActions : \[\]/.test(REGISTRY_JS),
    'registerConnectorTools must read connector.eagerActions and register each as its own top-level tool');
  // Dispatcher routes umbrella → action handler.
  assert.ok(/buildUmbrellaDispatcher/.test(REGISTRY_JS),
    'buildUmbrellaDispatcher must exist — it routes `<kind>_action({action, params})` to the right action handler');
});

test('connector_actions discovery tool is registered + dispatched + deferred (not eager)', () => {
  assert.ok(SCHEMAS['connector_actions'], 'ConnectorActionsInput must be in SCHEMAS');
  assert.ok(/case 'connector_actions': return await this\.connectorActions/.test(INDEX_TS),
    'connector_actions must dispatch to the connectorActions handler');
  assert.ok(/async connectorActions\(args\)/.test(INDEX_TS),
    'connectorActions handler must be implemented');
  // NOT in KIND_EAGER.ORACLE — pairs with the umbrella as on-demand schema lookup.
  const ORACLE_JS = readFileSync(join(__dirname, 'oracle-tools.js'), 'utf8');
  const oracleSet = ORACLE_JS.match(/ORACLE: Object\.freeze\(\[([^\]]+)\]\)/);
  assert.ok(oracleSet);
  assert.ok(!/connector_actions/.test(oracleSet[1]),
    'connector_actions must NOT be in KIND_EAGER.ORACLE (deferred via tool_search by design)');
});

// ── Stratified connector_list (CONNECTOR-PLANE-V2 §3, 2026-05-31) ──────────

test('connector_list: stratified handler has 3 branches (default / filter / scope:all)', () => {
  // V2 spec §3: bare default → active only, filter → matches, scope:all → paginated catalog.
  // `unboundKinds` is REMOVED from v1 — the model uses capability_resolve for intent → kind
  // and scope:'all' for the rare marketplace browse.
  assert.ok(/scope: 'active' \| 'all'/.test(INDEX_TS) || /scope:\s*'active'\s*\|\s*'all'/.test(INDEX_TS),
    'listConnectorCatalog must declare a `scope: "active" | "all"` parameter');
  assert.ok(/total_active/.test(INDEX_TS) && /total_catalog/.test(INDEX_TS),
    "default (no filter, scope='active') payload must expose total_active + total_catalog");
  assert.ok(/page: \{ startIdx,/.test(INDEX_TS),
    "scope='all' branch must paginate (page.startIdx / count / total)");
  // v1 surfaced `unboundKinds: string[]` as a convenience array; v2 removes the field. The
  // word may still appear in explanatory comments — gate on its use AS A FIELD (colon-suffixed
  // or array-literal) to allow the v1-removal docstring to remain.
  assert.ok(!/unboundKinds\s*:/.test(INDEX_TS) && !/unboundKinds\.push/.test(INDEX_TS),
    'unboundKinds was the v1 lean-default convenience array; v2 removes the FIELD (the comment may still reference it for history)');
});

// ── Channel-routing fix (post-deploy QA, 2026-05-31) ───────────────────────

test('channel-routing: grp.<id> normalizes to channel.grp.<id> for the ChannelRelayConsumer filter', () => {
  // Root cause of "widget never lands in chat" post-Phase-1: ChannelRelayConsumer's filter is
  // `t.*.agents.inbox.channel.>`. When connector_suggest publishes to `agents.inbox.grp.<id>`,
  // the consumer doesn't see it and the widget never reaches the chat surface. The
  // normalizeChannelTarget helper inside AgentMCPServer + every channel-bound deliverToInbox
  // call site is the fix. Static-grep both invariants here.
  assert.ok(/normalizeChannelTarget\(\s*channelId\s*:\s*string\s*\)/.test(INDEX_TS),
    'normalizeChannelTarget helper must be declared');
  // oracleSuggestConnector is the connector-card channel delivery and MUST normalize before
  // publishing. (The continuation handlers no longer post to a channel — connect-card state is
  // FE-derived now, so there is nothing to normalize there.) Match the deliverToInbox arg expression.
  const normalizedCalls = (INDEX_TS.match(/deliverToInbox\(\s*this\.normalizeChannelTarget\(/g) || []).length;
  assert.ok(normalizedCalls >= 1,
    `connector_suggest's deliverToInbox must normalize the channel target (found ${normalizedCalls}). If you removed the normalization, the widget vanishes from grp.<uuid> channels.`);
  // Widget-routing audit (2026-06-14): widget_post AND ask_user must ALSO route their channel target
  // through normalizeChannelTarget — not a hand-rolled prefix. ask_user shipped its own inline form
  // that left `dm.` unprefixed, so an elicit in a DM published to inbox.dm.<x>, missed the relay
  // filter, and the question rendered nowhere while the agent hung. Count the canonical assignment so a
  // reintroduced hand-rolled normalizer fails here.
  const normTargetAssigns = (INDEX_TS.match(/const target = this\.normalizeChannelTarget\(channelId\)/g) || []).length;
  assert.ok(normTargetAssigns >= 2,
    `widget_post AND ask_user must both route their channel target through normalizeChannelTarget (found ${normTargetAssigns}). A hand-rolled prefix that omits dm. makes the widget vanish in DMs.`);
  // And no live normalizer may pass dm. through unprefixed (the exact ask_user regression).
  assert.ok(!/startsWith\('dm\.'\)\s*\)\s*\n?\s*\?\s*channelId/.test(INDEX_TS),
    'no inline normalizer may return a bare dm.<a>.<b> target — it misses the relay filter; prefix via normalizeChannelTarget');
  // The helper's actual behavior — `grp.X` → `channel.grp.X`, `global` → `channel.global`, etc.
  // The class can't be imported without booting NATS, so we smoke-test the rule pure AND pin the
  // mirror to the real source below (the drift guard) so the two can never silently diverge again.
  const normalize = (channelId) => {
    if (channelId.startsWith('channel.')) return channelId;
    if (channelId.startsWith('dm.') || channelId.startsWith('grp.')) return `channel.${channelId}`;
    if (channelId === 'global') return `channel.${channelId}`;
    return channelId;
  };
  assert.equal(normalize('grp.abcd-1234'), 'channel.grp.abcd-1234', 'group channel prepends channel.');
  assert.equal(normalize('channel.global'), 'channel.global', 'already-prefixed unchanged');
  assert.equal(normalize('dm.alice.bob'), 'channel.dm.alice.bob', 'DM scope routes via relay (channel. prefix)');
  // REGRESSION (2026-06-14): the bare reserved id `global` (#general) is what the tool schema tells
  // the model to pass; it MUST normalize to `channel.global` or connector_suggest's widget publishes
  // to `agents.inbox.global`, misses the relay filter, and the connect card never renders.
  assert.equal(normalize('global'), 'channel.global', '#general bare id prepends channel.');
  assert.equal(normalize('oracle'), 'oracle', 'bare agent id unchanged (direct DM-to-agent path)');

  // DRIFT GUARD (root cause of the 2026-06-14 regression): the pure mirror above only stays honest if
  // it tracks the REAL impl. Pin it to source — the file's INDEX_TS static-assert pattern — so deleting
  // a branch in index.ts fails HERE, not silently in prod. The bare-`global` case slipped through
  // precisely because the mirror had drifted from normalizeChannelTarget and nothing caught it.
  const realNorm = INDEX_TS.match(/normalizeChannelTarget\(channelId: string\): string \{[\s\S]*?\n {2}\}/)?.[0] ?? '';
  assert.ok(realNorm, 'normalizeChannelTarget must exist in index.ts');
  assert.ok(/channelId === 'global'/.test(realNorm) && /channel\.\$\{channelId\}/.test(realNorm),
    'REAL normalizeChannelTarget must map bare `global` (#general) → channel.global, else connect cards vanish from #general');
  assert.ok(/startsWith\('dm\.'\)/.test(realNorm) && /startsWith\('grp\.'\)/.test(realNorm),
    'REAL normalizeChannelTarget must route dm./grp. targets through the channel. prefix');
});

// ── Rebuild A — capability_resolve tool ────────────────────────────────────

test('capability_resolve: schema is registered + deferred (NOT in ORACLE_EAGER)', () => {
  // The tool must exist in SCHEMAS (Zod boundary validation).
  assert.ok(SCHEMAS['capability_resolve'], 'capability_resolve must be in SCHEMAS');
  const ok = SCHEMAS['capability_resolve'].safeParse({ intent: 'email' });
  assert.equal(ok.success, true);
  const empty = SCHEMAS['capability_resolve'].safeParse({ intent: '' });
  assert.equal(empty.success, false, 'empty intent must fail validation');
  // The handler must be wired in callToolDispatch.
  assert.ok(/case 'capability_resolve': return await this\.resolveCapability/.test(INDEX_TS),
    'capability_resolve must dispatch to resolveCapability handler');
  // The tool MUST NOT be in KIND_EAGER.ORACLE (deferred-by-design — keeps eager surface tight).
  const ORACLE_JS = readFileSync(join(__dirname, 'oracle-tools.js'), 'utf8');
  const oracleSet = ORACLE_JS.match(/ORACLE: Object\.freeze\(\[([^\]]+)\]\)/);
  assert.ok(oracleSet);
  assert.ok(!/capability_resolve/.test(oracleSet[1]),
    'capability_resolve must NOT be in KIND_EAGER.ORACLE — deferred behind tool_search by design');
});

// ── Phase 8 — eager-set hygiene anti-regression ───────────────────────────

test('Phase 8: connector_binding_list is NOT in the Oracle eager set (deferred only)', () => {
  // If a future edit re-promotes the deprecated tool to KIND_EAGER.ORACLE, Oracle's prompt will
  // start mentioning it again and the two-tool dance returns. The eager set lives in
  // oracle-tools.js KIND_EAGER.ORACLE; assert directly to lock the contract.
  // The TS-side oracle-tools.js is loaded via require — check the JS file directly.
  const ORACLE_JS = readFileSync(join(__dirname, 'oracle-tools.js'), 'utf8');
  const oracleSet = ORACLE_JS.match(/ORACLE: Object\.freeze\(\[([^\]]+)\]\)/);
  assert.ok(oracleSet, 'KIND_EAGER.ORACLE kind-eager declaration must exist');
  assert.ok(!/connector_binding_list/.test(oracleSet[1]),
    'connector_binding_list must NOT be in KIND_EAGER.ORACLE (deprecated; deferred only)');
});
