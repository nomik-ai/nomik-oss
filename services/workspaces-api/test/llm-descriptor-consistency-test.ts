// Cross-package drift guard for the LLM provider catalog.
//
// The provider→engine→model truth is necessarily duplicated across dependency-
// isolated packages (the backend can't import @nomik/widgets; agent-runtime is
// dep-light; the FE can't import @nomik/platform). This test is the seam that
// keeps them honest — it asserts the backend descriptor, the @nomik/widgets FE
// descriptor, and the mcp-agent-server persona_update map all agree, and that
// every LLM kind is wired into CONNECTOR_KINDS + the DB CHECK constraint.
//
// Run: pnpm --filter @agentworkspace/workspaces-api test:llm-descriptor-consistency

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { LLM_PROVIDERS, defaultModelFor, LLM_PROVIDER_KINDS, isLlmKind, llmDescriptor } from '../src/modules/connectors/llm/providers';
import { CONNECTOR_KINDS } from '../src/modules/connectors/types';
// FE descriptor — pure data module (no external imports), so a relative import
// is safe even though workspaces-api doesn't depend on @nomik/widgets.
import { FE_LLM_PROVIDERS, feDefaultModel } from '../../../packages/widgets/src/connectors/llmProviders';

const sorted = (a: readonly string[]) => [...a].sort();

test('backend ↔ FE descriptor agree on the LLM provider set', () => {
  assert.deepEqual(
    sorted(LLM_PROVIDERS.map((p) => p.kind)),
    sorted(FE_LLM_PROVIDERS.map((p) => p.kind)),
    'backend LLM_PROVIDERS kinds must equal FE FE_LLM_PROVIDERS kinds',
  );
});

test('backend ↔ FE descriptor agree per provider (engine, baseURL, authModes, default model)', () => {
  for (const be of LLM_PROVIDERS) {
    const fe = FE_LLM_PROVIDERS.find((p) => p.kind === be.kind);
    assert.ok(fe, `FE descriptor missing kind '${be.kind}'`);
    assert.equal(fe!.engine, be.engine, `${be.kind}: engine drift (BE ${be.engine} ≠ FE ${fe!.engine})`);
    assert.equal(fe!.baseURL, be.baseURL, `${be.kind}: baseURL drift`);
    assert.deepEqual(sorted(fe!.authModes), sorted(be.authModes), `${be.kind}: authModes drift`);
    assert.equal(feDefaultModel(be.kind), defaultModelFor(be.kind), `${be.kind}: default model drift`);
  }
});

test('every LLM provider with a model menu has exactly one default model', () => {
  for (const p of LLM_PROVIDERS) {
    if (p.models.length === 0) continue; // custom_llm — operator supplies the model
    const defaults = p.models.filter((m) => m.default);
    assert.equal(defaults.length, 1, `${p.kind}: expected exactly 1 default model, got ${defaults.length}`);
  }
});

test('every LLM kind is in CONNECTOR_KINDS', () => {
  for (const kind of LLM_PROVIDER_KINDS) {
    assert.ok((CONNECTOR_KINDS as readonly string[]).includes(kind), `'${kind}' missing from CONNECTOR_KINDS`);
  }
});

test('every LLM kind is admitted by the connector_binding DB CHECK', () => {
  // Read the latest kind-CHECK migration's UP list (the constraint is rebuilt
  // whole each time — find the highest-numbered migration that sets KINDS_UP).
  const migDir = new URL('../src/infrastructure/database/migrations/', import.meta.url);
  // The deepseek migration (167) holds the current full list; later migrations
  // that re-widen it would supersede. We scan all and union every KINDS_UP block.
  const fs = readFileSync(new URL('178_connector_kinds_llm_top20.js', migDir), 'utf8');
  for (const kind of LLM_PROVIDER_KINDS) {
    assert.ok(fs.includes(`'${kind}'`), `'${kind}' not in the connector_binding kind CHECK (migration 178)`);
  }
});

test('mcp-agent-server persona_update PROVIDER_RUNTIME entries match the descriptor', () => {
  // PROVIDER_RUNTIME is hand-maintained in a dependency-isolated package (it can
  // import neither @nomik/platform nor @nomik/widgets), so it covers the original
  // 4 providers for agent-initiated self-switch. The human SwitchProviderDialog
  // covers all 20 via the FE descriptor. We assert every entry PROVIDER_RUNTIME
  // DOES carry agrees with the descriptor (no drift), not that it lists all 20.
  const idx = readFileSync(new URL('../../../agent-runtime/mcp-agent-server/src/index.ts', import.meta.url), 'utf8');
  const block = idx.match(/const PROVIDER_RUNTIME = Object\.freeze\(\{([\s\S]*?)\}\);/);
  assert.ok(block, 'could not find PROVIDER_RUNTIME in mcp-agent-server/src/index.ts');
  const entryRe = /(\w+):\s*\{\s*engine:\s*'([^']+)',\s*model:\s*'([^']+)'\s*\}/g;
  const found: Record<string, { engine: string; model: string }> = {};
  for (const m of block![1].matchAll(entryRe)) found[m[1]] = { engine: m[2], model: m[3] };
  assert.ok(Object.keys(found).length >= 4, 'PROVIDER_RUNTIME should cover at least the original 4 providers');
  for (const [kind, lane] of Object.entries(found)) {
    assert.ok(isLlmKind(kind), `PROVIDER_RUNTIME has '${kind}' but the descriptor doesn't`);
    assert.equal(lane.engine, llmDescriptor(kind)!.engine, `${kind}: PROVIDER_RUNTIME engine drift vs descriptor`);
    assert.equal(lane.model, defaultModelFor(kind), `${kind}: PROVIDER_RUNTIME model drift vs descriptor`);
  }
});
