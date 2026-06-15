#!/usr/bin/env node
// WS-CONNECTORS-LLM — registry + validator dispatch acceptance.
//
// Pure-shape contracts. Doesn't hit real provider endpoints (those require
// real keys; gated behind RUN_LIVE_PROVIDER_TESTS=1 in a future end-to-end
// suite). This file proves:
//
//   1) REGISTRY: catalog has the 6 expected kinds with the right authModes
//      whitelists per D52. Banned modes (anthropic+subscription,
//      google+subscription) are STRUCTURALLY ABSENT from the whitelists.
//   2) VALIDATOR — UNSUPPORTED MODES: validateLlmCredential returns
//      `not_supported_yet` for every (kind, authMode) pair beyond api_key
//      (subscription, wif, wif_admin_minted, vertex_wif). Those flows ship
//      in later phases; v1 must surface them as 501 to the API caller.
//   3) VALIDATOR — INVALID INPUT: empty apiKey returns `invalid_credential`
//      BEFORE any HTTP call (defensive guard, no network burn).
//   4) VALIDATOR — NON-LLM KINDS: dispatch returns `not_supported_yet` for
//      stripe/slack/github (those use OAuth, not paste — the paste flow
//      controller 501s them; this is the validator-layer defense).
//
// Usage: pnpm --filter @nomik/platform run test:llm-connectors

import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

const connectorsModulePath = resolve(
  __dirname,
  '../../../services/workspaces-api/dist/modules/connectors/index.js',
);
let connectorsModule;
try {
  connectorsModule = requireFromHere(connectorsModulePath);
} catch (err) {
  console.error(
    `\n❌ Could not load workspaces-api connectors module from ${connectorsModulePath}.\n` +
      `   Run: pnpm --filter @agentworkspace/workspaces-api run build\n` +
      `   ${err.message}`,
  );
  process.exit(2);
}
const { getConnector, listConnectors, CONNECTOR_KINDS, AUTH_METHODS } = connectorsModule;

// validateLlmCredential lives under modules/connectors/llm/, not the top-level
// connectors index. Require it directly from its dist sub-path.
const llmModulePath = resolve(
  __dirname,
  '../../../services/workspaces-api/dist/modules/connectors/llm/index.js',
);
const { validateLlmCredential } = requireFromHere(llmModulePath);

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

async function main() {
  // ── 1) REGISTRY — kinds + authModes ────────────────────────────────────────
  console.log('▶ 1) Registry: 6 kinds, ToS-asymmetric authModes per D52');
  const kinds = CONNECTOR_KINDS;
  check(
    `CONNECTOR_KINDS has 6 entries`,
    Array.isArray(kinds) && kinds.length === 6,
    `got: ${JSON.stringify(kinds)}`,
  );
  for (const k of ['stripe', 'slack', 'github', 'anthropic', 'openai', 'google']) {
    check(`kind '${k}' in CONNECTOR_KINDS`, kinds.includes(k));
  }

  const all = listConnectors();
  check(`listConnectors returns 6 connectors`, all.length === 6, `got ${all.length}`);

  const a = getConnector('anthropic');
  check(`Anthropic registered`, !!a);
  check(
    `Anthropic.authModes = [api_key, wif]`,
    a && JSON.stringify(a.authModes) === JSON.stringify(['api_key', 'wif']),
    `got ${JSON.stringify(a?.authModes)}`,
  );
  check(
    `Anthropic.authModes does NOT include 'subscription' (ToS guardrail)`,
    a && !a.authModes.includes('subscription'),
  );

  const o = getConnector('openai');
  check(`OpenAI registered`, !!o);
  check(
    `OpenAI.authModes = [api_key, wif_admin_minted] (subscription dropped per D65)`,
    o && JSON.stringify(o.authModes) === JSON.stringify(['api_key', 'wif_admin_minted']),
    `got ${JSON.stringify(o?.authModes)}`,
  );
  check(
    `OpenAI.authModes does NOT include 'subscription' (D65: symmetric three-provider model)`,
    o && !o.authModes.includes('subscription'),
  );

  const g = getConnector('google');
  check(`Google registered`, !!g);
  check(
    `Google.authModes = [api_key, vertex_wif]`,
    g && JSON.stringify(g.authModes) === JSON.stringify(['api_key', 'vertex_wif']),
    `got ${JSON.stringify(g?.authModes)}`,
  );
  check(
    `Google.authModes does NOT include 'subscription' (ToS guardrail)`,
    g && !g.authModes.includes('subscription'),
  );

  const stripe = getConnector('stripe');
  check(`Stripe still works (regression check): authModes=[oauth]`,
    stripe && JSON.stringify(stripe.authModes) === JSON.stringify(['oauth']));

  // ── 2) VALIDATOR — unsupported modes → not_supported_yet ──────────────────
  console.log('▶ 2) Validator dispatch: non-api_key modes return not_supported_yet');
  for (const mode of ['wif', 'wif_admin_minted', 'vertex_wif']) {
    const r = await validateLlmCredential({
      kind: 'anthropic', authMode: mode, payload: { apiKey: 'sk-ant-anything' },
    });
    check(
      `anthropic+${mode} → not_supported_yet`,
      r.ok === false && r.reason === 'not_supported_yet',
      JSON.stringify(r),
    );
  }

  // ── 3) VALIDATOR — invalid input → no HTTP call, invalid_credential ───────
  console.log('▶ 3) Validator input guard: empty apiKey → invalid_credential');
  const empty = await validateLlmCredential({
    kind: 'anthropic', authMode: 'api_key', payload: { apiKey: '' },
  });
  check(`anthropic + empty key → invalid_credential`,
    empty.ok === false && empty.reason === 'invalid_credential', JSON.stringify(empty));

  const missing = await validateLlmCredential({
    kind: 'openai', authMode: 'api_key', payload: {},
  });
  check(`openai + missing apiKey → invalid_credential`,
    missing.ok === false && missing.reason === 'invalid_credential', JSON.stringify(missing));

  // ── 4) VALIDATOR — non-LLM kinds → not_supported_yet ──────────────────────
  console.log('▶ 4) Validator dispatch: non-LLM kinds return not_supported_yet');
  for (const k of ['stripe', 'slack', 'github']) {
    const r = await validateLlmCredential({
      kind: k, authMode: 'api_key', payload: { apiKey: 'whatever' },
    });
    check(`${k}+api_key → not_supported_yet`,
      r.ok === false && r.reason === 'not_supported_yet', JSON.stringify(r));
  }

  // ── 5) AUTH_METHODS enum extension ────────────────────────────────────────
  console.log('▶ 5) AUTH_METHODS enum includes the 3 LLM federation modes');
  for (const m of ['wif', 'wif_admin_minted', 'vertex_wif']) {
    check(`AUTH_METHODS includes '${m}'`, AUTH_METHODS.includes(m));
  }
  check(
    `AUTH_METHODS does NOT include 'subscription' (D65: dropped 2026-05-24)`,
    !AUTH_METHODS.includes('subscription'),
  );

  if (failures > 0) {
    console.error(`\n❌ llm-connectors FAILED: ${failures} check(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ llm-connectors PASSED: 6 kinds registered, ToS guardrail structural, validator dispatch correct');
}

main().catch((err) => {
  console.error('test crashed:', err);
  process.exit(1);
});
