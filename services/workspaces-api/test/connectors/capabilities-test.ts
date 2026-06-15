// Phase 3 (Connector Plane, 2026-05-31) — capabilities + aliases contract.
//
// The agent surface confused `kind:"gmail"` with "unknown kind" because the
// platform bundles Gmail under `google_workspace`. Aliases close that gap; the
// `Capability` enum gives the model an intent-routable layer above kinds.
//
// These tests pin the user-visible behavior the model depends on:
//   - every kind that should be intent-routable has ≥1 capability,
//   - every alias resolves unambiguously to exactly one canonical kind,
//   - the load-bearing aliases (gmail → google_workspace, gh → github) are present.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPABILITIES,
  type Capability,
  getCapabilities,
  getAliases,
  getSynonymsForCapability,
  getSynonymsForKind,
  resolveConnectorKind,
  findKindsByCapability,
} from '../../src/modules/connectors/capabilities';
import { listConnectors } from '../../src/modules/connectors/registry';

const validKinds = new Set(listConnectors().map((c) => c.kind));

test('CAPABILITIES: curated set, no duplicates', () => {
  const seen = new Set<Capability>();
  for (const cap of CAPABILITIES) {
    assert.ok(!seen.has(cap), `duplicate capability: ${cap}`);
    seen.add(cap);
  }
  assert.ok(CAPABILITIES.length >= 10, 'taxonomy should cover the major intent classes');
});

test('every declared capability resolves to ≥1 connector', () => {
  for (const cap of CAPABILITIES) {
    const kinds = findKindsByCapability(cap);
    assert.ok(kinds.length > 0, `capability "${cap}" has no connector — orphaned tag, drop or wire`);
  }
});

test('every alias resolves to a real catalog kind (no orphan aliases)', () => {
  for (const kind of validKinds) {
    for (const alias of getAliases(kind)) {
      const resolved = resolveConnectorKind(alias, validKinds);
      assert.ok(resolved, `alias "${alias}" did not resolve`);
      assert.equal(resolved.kind, kind, `alias "${alias}" must resolve back to "${kind}"`);
      assert.equal(resolved.resolvedFromAlias, alias.toLowerCase());
    }
  }
});

test('aliases are globally unique (no alias resolves to two kinds)', () => {
  const owners = new Map<string, string>();
  for (const kind of validKinds) {
    for (const alias of getAliases(kind)) {
      const existing = owners.get(alias);
      assert.ok(!existing, `alias "${alias}" claimed by both "${existing}" and "${kind}"`);
      owners.set(alias, kind);
    }
  }
});

test('resolveConnectorKind: canonical kind passes through with no alias provenance', () => {
  const r = resolveConnectorKind('google_workspace', validKinds);
  assert.ok(r);
  assert.equal(r.kind, 'google_workspace');
  assert.equal(r.resolvedFromAlias, null);
});

test('resolveConnectorKind: load-bearing aliases (regression for the email-fetch flow)', () => {
  // The original Nomik trace called connector_suggest({kind:"gmail",...}) and got
  // "unknown kind" — the alias map closes that exact case.
  const gmail = resolveConnectorKind('gmail', validKinds);
  assert.ok(gmail);
  assert.equal(gmail.kind, 'google_workspace');
  assert.equal(gmail.resolvedFromAlias, 'gmail');
  // Other common synonyms the model is likely to emit on first try.
  for (const alias of ['gcal', 'gdrive', 'google_calendar', 'google_drive', 'gh']) {
    const r = resolveConnectorKind(alias, validKinds);
    assert.ok(r, `alias "${alias}" must resolve`);
  }
});

test('resolveConnectorKind: case-insensitive + trims whitespace', () => {
  assert.equal(resolveConnectorKind('GMAIL', validKinds)?.kind, 'google_workspace');
  assert.equal(resolveConnectorKind('  gh  ', validKinds)?.kind, 'github');
});

test('resolveConnectorKind: unknown input returns null', () => {
  assert.equal(resolveConnectorKind('definitely-not-a-thing', validKinds), null);
  assert.equal(resolveConnectorKind('', validKinds), null);
});

test('google_workspace has bundle capabilities (email + calendar + cloud_storage)', () => {
  // The single OAuth grant covers three product surfaces; if the capabilities row
  // ever drops one, intent-routing breaks ("email" stops resolving to GW etc.).
  const caps = getCapabilities('google_workspace');
  assert.ok(caps.includes('email'), 'google_workspace must declare email');
  assert.ok(caps.includes('calendar'), 'google_workspace must declare calendar');
  assert.ok(caps.includes('cloud_storage'), 'google_workspace must declare cloud_storage');
});

test('findKindsByCapability: returns kinds in KIND_CAPABILITIES insertion order', () => {
  // The function's doc says "the catalog's natural listing order surfaces" — so
  // a capability like `banking` (8 kinds declared in a specific order) must return
  // them in that order, not alphabetized, not reversed, not arbitrary. If a future
  // refactor (e.g. swapping Object.entries for a Map iteration) breaks this, the
  // model's first-suggestion ranking shifts silently. Lock the contract.
  const banking = findKindsByCapability('banking');
  assert.deepEqual(
    banking,
    ['qonto', 'revolut', 'wise', 'mercury', 'brex', 'ramp', 'plaid', 'gocardless'],
    'banking kinds must surface in declared order (matches KIND_CAPABILITIES literal layout)',
  );
});

// CONNECTOR-PLANE-V2 §4 — operator-curated eagerActions allowlist. Each eager action gets its
// OWN top-level MCP tool (alongside the kind-wide umbrella), so every entry costs ~120 tok in
// every model turn for every workspace where that connector is bound. Cap at 2 per connector
// so the budget stays predictable as we onboard more connectors. Every eager name must also be
// a real action on the connector (no typos / orphan promotions).
test('Connector.eagerActions ≤ 2 per connector, and every name is a real action', () => {
  for (const connector of listConnectors()) {
    const eager = connector.eagerActions ?? [];
    assert.ok(
      eager.length <= 2,
      `${connector.kind}.eagerActions has ${eager.length} entries — cap is 2 (CONNECTOR-PLANE-V2 §4). Each eager action costs ~120 tok/turn; promote sparingly.`,
    );
    const actionNames = new Set((connector.actions ?? []).map((a) => a.name));
    for (const name of eager) {
      assert.ok(actionNames.has(name), `${connector.kind}.eagerActions contains "${name}" which is not a declared action on this connector`);
    }
  }
});

// CONNECTOR-PLANE-V2 §5 — every capability needs synonyms so the ranker bridges free-text
// intent to capability tags without a transformer embedding runtime. <3 synonyms per tag means
// curation is too thin; the model will miss intents that don't use the exact tag word.
test('every Capability has ≥3 synonyms (the v2 ranker depends on curated coverage)', () => {
  for (const cap of CAPABILITIES) {
    const syns = getSynonymsForCapability(cap);
    assert.ok(
      syns.length >= 3,
      `capability "${cap}" has only ${syns.length} synonyms; needs ≥3 so the ranker can bridge intent phrasings. Add to CAPABILITY_SYNONYMS in capabilities.ts.`,
    );
  }
});

test('getSynonymsForKind: flattens + deduplicates across the kinds capabilities', () => {
  // google_workspace declares email + calendar + scheduling + cloud_storage → all four
  // capability synonym sets land on its row, deduped.
  const gw = getSynonymsForKind('google_workspace');
  assert.ok(gw.includes('mail') && gw.includes('inbox'), 'email synonyms must flatten onto google_workspace');
  assert.ok(gw.includes('event') || gw.includes('meeting'), 'calendar synonyms must flatten onto google_workspace');
  assert.ok(gw.includes('file') || gw.includes('drive'), 'cloud_storage synonyms must flatten onto google_workspace');
  // Dedup check: synonyms shared across capabilities ("appointment" in calendar AND scheduling)
  // appear once.
  const counts = new Map<string, number>();
  for (const s of gw) counts.set(s, (counts.get(s) ?? 0) + 1);
  for (const [s, n] of counts) assert.equal(n, 1, `synonym "${s}" duplicated in getSynonymsForKind output`);
});

test('KIND_ALIASES keys never shadow canonical kind names (silent-dead-alias guard)', () => {
  // resolveConnectorKind checks validKinds.has(norm) BEFORE consulting KIND_ALIASES,
  // so an alias that happens to equal a real kind would be silently unreachable.
  // The bug class: someone adds {github: 'gh'} thinking 'github' is the alias —
  // it isn't; it's the canonical kind. Resolution returns {kind:'github'} via the
  // first branch and the entry never fires. Surface as a test failure at module load.
  for (const kind of validKinds) {
    for (const alias of getAliases(kind)) {
      assert.ok(
        !validKinds.has(alias),
        `alias "${alias}" (→ "${kind}") collides with a canonical kind name — the entry is silently dead because resolveConnectorKind short-circuits on canonical-kind match`,
      );
    }
  }
});
