#!/usr/bin/env node
// WS3 step 3 — proves ModelPolicy is the single model-resolution chokepoint
// (locked decision §218). Every container-creation path flows through
// ModelPolicy.resolve(); a future per-turn switch / /api/models/resolve
// endpoint calls the same function.
//
// Pure JS — no DB, no NATS. Verifies (Policy v2, 2026-06-06 — Opus ceiling removed):
//   1. NO model ceiling — Opus (any variant) passes through unchanged.
//   2. Sonnet passes through unchanged.
//   3. Haiku passes through unchanged.
//   4. Non-Claude engine models (codex, gemini, openai) pass through untouched.
//   5. Resolution order: request → persona → env → SONNET_DEFAULT.
//   6. Engine resolution: request → persona → 'claude' default.
//   7. anthropicShimModel: non-Claude resolved → Sonnet (Claude-CLI shim
//      requires a valid Claude model).
//
// Usage: pnpm --filter @nomik/platform run test:model-policy

import { ModelPolicy, SONNET_DEFAULT } from '../../../services/runtime-api/dist/application/services/ModelPolicy.js';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
}

console.log('▶ 1) NO ceiling — Opus passes through (cost caps bound spend, not a model gate)');
for (const opus of ['claude-opus-4-7', 'claude-opus-3-5', 'claude-OPUS-4-1', 'opus-something-weird']) {
  const r = ModelPolicy.resolve({ requestedModel: opus });
  check(`opus '${opus}' → passes through unchanged`, r.model === opus, r);
}

console.log('▶ 2) Sonnet pass-through');
const sonnetR = ModelPolicy.resolve({ requestedModel: 'claude-sonnet-4-6' });
check('sonnet passes through unchanged', sonnetR.model === 'claude-sonnet-4-6');

console.log('▶ 3) Haiku pass-through');
const haikuR = ModelPolicy.resolve({ requestedModel: 'claude-haiku-4-5-20251001' });
check('haiku passes through unchanged', haikuR.model === 'claude-haiku-4-5-20251001');

console.log('▶ 4) Non-Claude engine models pass through');
for (const m of ['gpt-5-codex', 'gemini-2.5-pro', 'gpt-4o', 'local-llama-70b']) {
  const r = ModelPolicy.resolve({ requestedModel: m });
  check(`non-Claude '${m}' passes through`, r.model === m);
}

console.log('▶ 5) Resolution order — request → persona → env → SONNET_DEFAULT');
const noneR = ModelPolicy.resolve({});
check('no inputs → SONNET_DEFAULT', noneR.model === SONNET_DEFAULT && noneR.engine === 'claude');

const envOnly = ModelPolicy.resolve({ envModel: 'gemini-2.5-flash' });
check('env-only → env wins', envOnly.model === 'gemini-2.5-flash');

const personaWinsOverEnv = ModelPolicy.resolve({
  persona: { model: 'claude-haiku-4-5-20251001' },
  envModel: 'gemini-2.5-flash'
});
check('persona wins over env', personaWinsOverEnv.model === 'claude-haiku-4-5-20251001');

const requestWinsOverAll = ModelPolicy.resolve({
  requestedModel: 'gpt-5-codex',
  persona: { model: 'claude-haiku-4-5-20251001' },
  envModel: 'gemini-2.5-flash'
});
check('request wins over persona+env', requestWinsOverAll.model === 'gpt-5-codex');

// A persona/env-supplied Opus is honored too — no ceiling anywhere.
const personaOpus = ModelPolicy.resolve({ persona: { model: 'claude-opus-4-7' } });
check('persona-supplied opus passes through (no ceiling)', personaOpus.model === 'claude-opus-4-7');

console.log('▶ 6) Engine resolution');
const engineRequest = ModelPolicy.resolve({ requestedEngine: 'codex', requestedModel: 'gpt-5-codex' });
check('engine=codex requested', engineRequest.engine === 'codex');
const enginePersona = ModelPolicy.resolve({ persona: { engine: 'gemini', model: 'gemini-3-pro' } });
check('engine from persona', enginePersona.engine === 'gemini');
const engineDefault = ModelPolicy.resolve({});
check('engine defaults to claude', engineDefault.engine === 'claude');

console.log('▶ 7) anthropicShimModel — Claude CLI back-compat');
check('Claude model → itself', ModelPolicy.anthropicShimModel('claude-haiku-4-5-20251001') === 'claude-haiku-4-5-20251001');
check('non-Claude → SONNET_DEFAULT', ModelPolicy.anthropicShimModel('gpt-5-codex') === SONNET_DEFAULT);
check('empty → SONNET_DEFAULT', ModelPolicy.anthropicShimModel('') === SONNET_DEFAULT);

console.log(failures === 0
  ? '\n✅ ModelPolicy: chokepoint holds, no ceiling, resolution honored — all hold'
  : `\n❌ ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
