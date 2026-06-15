#!/usr/bin/env node
// WS-CONNECTORS-PLATFORM — credential-deriver registry + OpenAI admin-mint
// acceptance.
//
// Verifies the generic CredentialDeriver pattern shipped 2026-05-24 (the
// first reusable abstraction for one-shot setup flows: OpenAI admin-key
// mint today; Anthropic WIF + Vertex WIF later).
//
// Contracts:
//   1) REGISTRY — openai+wif_admin_minted is registered after the LLM
//      sub-path imports. Future derivers (anthropic+wif, google+vertex_wif)
//      are NOT registered yet → getDeriver returns undefined for them.
//   2) DISPATCH — getDeriver picks the right deriver by (kind, authMode).
//      Mismatched pairs return undefined.
//   3) INVALID INPUT — derive() with empty adminKey returns
//      `invalid_input` BEFORE any HTTP call (defensive guard; no network
//      burn on bad input).
//   4) NETWORK PATH — derive() against a mocked OpenAI Admin API returns
//      `ok=true` with the expected payload shape ({ apiKey, projectId,
//      serviceAccountId, serviceAccountName }) and the admin key is NEVER
//      reflected back in the result.
//   5) FAILURE PATHS — mocked 401 from the admin endpoint returns
//      `invalid_credential`; timeout returns `provider_unreachable`.
//
// Usage: pnpm --filter @nomik/platform run test:credential-derivers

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
    `\n❌ Could not load workspaces-api connectors module.\n` +
      `   Run: pnpm --filter @agentworkspace/workspaces-api run build\n   ${err.message}`,
  );
  process.exit(2);
}

// The deriver registry lives in modules/connectors/credentialDerivers; the LLM
// sub-path's index.ts side-effect-imports the openaiAdminMintDeriver and calls
// registerDeriver(). To ensure registration ran, we also require the LLM
// sub-path explicitly here.
requireFromHere(resolve(__dirname, '../../../services/workspaces-api/dist/modules/connectors/llm/index.js'));

const credentialDeriversPath = resolve(
  __dirname,
  '../../../services/workspaces-api/dist/modules/connectors/credentialDerivers.js',
);
const { getDeriver } = requireFromHere(credentialDeriversPath);

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

// ── Test 4/5 helper: mock fetch with controllable responses ────────────────
function withMockedFetch(responses, body) {
  const orig = globalThis.fetch;
  let idx = 0;
  globalThis.fetch = async (url, init) => {
    const r = responses[idx++];
    if (typeof r === 'function') return r(url, init);
    if (r instanceof Error) throw r;
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      text: async () => JSON.stringify(r.body),
    };
  };
  return body().finally(() => { globalThis.fetch = orig; });
}

async function main() {
  const ctx = { workspaceId: 'ws-test-deriver-aaaa', principalId: 'p-test-deriver-bbbb' };

  // ── 1) REGISTRY ─────────────────────────────────────────────────────────
  console.log('▶ 1) Registry: OpenAI admin-mint + Anthropic WIF registered; future pairs not yet');
  const openaiMint = getDeriver('openai', 'wif_admin_minted');
  check('getDeriver(openai, wif_admin_minted) returns the deriver', !!openaiMint);
  check('deriver.kind === openai', openaiMint?.kind === 'openai');
  check('deriver.authMode === wif_admin_minted', openaiMint?.authMode === 'wif_admin_minted');

  // Phase 5b — 2nd deriver registered. Same registry, same dispatch shape.
  const anthropicWif = getDeriver('anthropic', 'wif');
  check('getDeriver(anthropic, wif) returns the deriver (Phase 5b)', !!anthropicWif);
  check('anthropic-wif.kind === anthropic', anthropicWif?.kind === 'anthropic');
  check('anthropic-wif.authMode === wif', anthropicWif?.authMode === 'wif');

  // Phase 5c — 3rd deriver registered. The "no abstraction until 3 callers"
  // LEAN justification is now lived-in: three distinct protocols (HTTP
  // Admin API, RFC 7523 jwt-bearer, RFC 8693 token-exchange + GCP SA
  // impersonation) all ride the same dispatch + persistence path.
  const vertexWif = getDeriver('google', 'vertex_wif');
  check('getDeriver(google, vertex_wif) returns the deriver (Phase 5c)', !!vertexWif);
  check('vertex-wif.kind === google', vertexWif?.kind === 'google');
  check('vertex-wif.authMode === vertex_wif', vertexWif?.authMode === 'vertex_wif');

  // D65 — subscription mode dropped from the enum entirely. The deriver
  // registry is shape-agnostic so undefined is still the right return; this
  // double-checks no zombie registration crept in.
  check(`getDeriver(openai, 'subscription') returns undefined (D65: mode dropped)`,
    getDeriver('openai', 'subscription') === undefined);

  // ── 2) DISPATCH (mismatched pairs) ──────────────────────────────────────
  console.log('▶ 2) Dispatch: mismatched (kind, authMode) pairs return undefined');
  check(`getDeriver(anthropic, wif_admin_minted) undefined`,
    getDeriver('anthropic', 'wif_admin_minted') === undefined);
  check(`getDeriver(openai, oauth) undefined`,
    getDeriver('openai', 'oauth') === undefined);
  check(`getDeriver(stripe, api_key) undefined`,
    getDeriver('stripe', 'api_key') === undefined);

  // ── 3) INVALID INPUT — no HTTP, returns invalid_input ──────────────────
  console.log('▶ 3) Input guard: empty/missing adminKey returns invalid_input');
  const emptyR = await openaiMint.derive({ adminKey: '' }, ctx);
  check(`empty adminKey → invalid_input`,
    emptyR.ok === false && emptyR.reason === 'invalid_input', JSON.stringify(emptyR));
  const missingR = await openaiMint.derive({}, ctx);
  check(`missing adminKey → invalid_input`,
    missingR.ok === false && missingR.reason === 'invalid_input', JSON.stringify(missingR));
  const nonStringR = await openaiMint.derive({ adminKey: 123 }, ctx);
  check(`non-string adminKey → invalid_input`,
    nonStringR.ok === false && nonStringR.reason === 'invalid_input', JSON.stringify(nonStringR));
  const badPrefixR = await openaiMint.derive({ adminKey: 'not-a-real-key' }, ctx);
  check(`wrong-prefix adminKey (no 'sk-') → invalid_input`,
    badPrefixR.ok === false && badPrefixR.reason === 'invalid_input', JSON.stringify(badPrefixR));

  // ── 4) NETWORK PATH — happy path with mocked OpenAI Admin API ──────────
  console.log('▶ 4) Mocked Admin API happy path: derives svc-acct, never echoes admin key');
  const mockProject = { id: 'proj_mock_123', name: 'nomik-ws-test', object: 'organization.project' };
  const mockSvc = {
    id: 'sa_mock_456',
    object: 'organization.project.service_account',
    name: 'nomik-runtime',
    api_key: { id: 'key_mock', value: 'sk-svcacct-MOCKED-VALUE-789', name: 'default' },
    project: { id: 'proj_mock_123', name: 'nomik-ws-test' },
  };
  const happy = await withMockedFetch(
    [{ status: 200, body: mockProject }, { status: 200, body: mockSvc }],
    () => openaiMint.derive({ adminKey: 'sk-admin-FAKE-TEST-KEY' }, ctx),
  );
  check(`happy path ok=true`, happy.ok === true, JSON.stringify(happy));
  check(`payload.apiKey === sk-svcacct-MOCKED-VALUE-789`,
    happy.ok && happy.payload.apiKey === 'sk-svcacct-MOCKED-VALUE-789');
  check(`payload.projectId === proj_mock_123`,
    happy.ok && happy.payload.projectId === 'proj_mock_123');
  check(`payload.serviceAccountId === sa_mock_456`,
    happy.ok && happy.payload.serviceAccountId === 'sa_mock_456');
  check(`tierDetected surfaces the project name`,
    happy.ok && happy.tierDetected === 'nomik-ws-' + ctx.workspaceId);
  const happyJson = JSON.stringify(happy);
  check(`admin key NEVER reflected back in the result`,
    !happyJson.includes('FAKE-TEST-KEY'),
    happyJson);

  // ── 5) FAILURE PATHS ────────────────────────────────────────────────────
  console.log('▶ 5) Failure paths: 401 admin → invalid_credential; timeout → provider_unreachable');
  const denied = await withMockedFetch(
    [{ status: 401, body: { error: { message: 'bad admin key' } } }],
    () => openaiMint.derive({ adminKey: 'sk-admin-WRONG' }, ctx),
  );
  check(`401 → invalid_credential`,
    denied.ok === false && denied.reason === 'invalid_credential', JSON.stringify(denied));

  const networkErr = await withMockedFetch(
    [new TypeError('fetch failed: ENOTFOUND')],
    () => openaiMint.derive({ adminKey: 'sk-admin-TEST' }, ctx),
  );
  check(`network error → provider_unreachable`,
    networkErr.ok === false && networkErr.reason === 'provider_unreachable', JSON.stringify(networkErr));

  const rateLimited = await withMockedFetch(
    [{ status: 429, body: { error: { message: 'rate limited' } } }],
    () => openaiMint.derive({ adminKey: 'sk-admin-TEST' }, ctx),
  );
  check(`429 → rate_limited`,
    rateLimited.ok === false && rateLimited.reason === 'rate_limited', JSON.stringify(rateLimited));

  // ── 6) ANTHROPIC WIF (2nd deriver — pattern validation) ─────────────────
  console.log('▶ 6) Anthropic WIF deriver: setup-only flow, no network, validates input + defaults');
  const wifMissing = await anthropicWif.derive({}, ctx);
  check(`anthropic-wif missing federationRuleId → invalid_input`,
    wifMissing.ok === false && wifMissing.reason === 'invalid_input', JSON.stringify(wifMissing));
  const wifBlank = await anthropicWif.derive({ federationRuleId: '   ' }, ctx);
  check(`anthropic-wif blank federationRuleId → invalid_input`,
    wifBlank.ok === false && wifBlank.reason === 'invalid_input', JSON.stringify(wifBlank));

  const wifOk = await anthropicWif.derive({ federationRuleId: 'wif-rule-xyz' }, ctx);
  check(`anthropic-wif happy path ok=true`, wifOk.ok === true, JSON.stringify(wifOk));
  check(`anthropic-wif persists federationRuleId verbatim`,
    wifOk.ok && wifOk.payload.federationRuleId === 'wif-rule-xyz');
  check(`anthropic-wif issuerUrl defaults when omitted`,
    wifOk.ok && typeof wifOk.payload.issuerUrl === 'string' && wifOk.payload.issuerUrl.length > 0);
  check(`anthropic-wif audience defaults to api.anthropic.com/v1/oauth/token`,
    wifOk.ok && wifOk.payload.audience === 'https://api.anthropic.com/v1/oauth/token');
  check(`anthropic-wif tierDetected surfaces the rule id`,
    wifOk.ok && wifOk.tierDetected === 'Federation: wif-rule-xyz');

  // Explicit issuer + audience override (enterprise rule configured against
  // a non-default token endpoint or alternative Nomik issuer host).
  const wifCustom = await anthropicWif.derive(
    { federationRuleId: 'r-custom', issuerUrl: 'https://my.idp.example/', audience: 'https://custom.aud/' },
    ctx,
  );
  check(`anthropic-wif honors explicit issuerUrl override`,
    wifCustom.ok && wifCustom.payload.issuerUrl === 'https://my.idp.example/');
  check(`anthropic-wif honors explicit audience override`,
    wifCustom.ok && wifCustom.payload.audience === 'https://custom.aud/');

  // ── 7) VERTEX WIF (3rd deriver — pattern is now validated by 3 callers) ─
  console.log('▶ 7) Vertex WIF deriver: validates GCP shape + accepts WIP provider URL as audience');
  const vwMissing = await vertexWif.derive({}, ctx);
  check(`vertex-wif missing gcpProjectId → invalid_input`,
    vwMissing.ok === false && vwMissing.reason === 'invalid_input', JSON.stringify(vwMissing));

  const vwBadWip = await vertexWif.derive(
    { gcpProjectId: 'p', workloadIdentityPool: 'not-a-url', serviceAccountEmail: 'x@x.iam.gserviceaccount.com' },
    ctx,
  );
  check(`vertex-wif rejects non-WIP-shaped pool URL`,
    vwBadWip.ok === false && vwBadWip.reason === 'invalid_input', JSON.stringify(vwBadWip));

  const vwBadSa = await vertexWif.derive(
    {
      gcpProjectId: 'p',
      workloadIdentityPool: 'https://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/providers/prov',
      serviceAccountEmail: 'not-an-sa-email',
    },
    ctx,
  );
  check(`vertex-wif rejects non-SA email`,
    vwBadSa.ok === false && vwBadSa.reason === 'invalid_input', JSON.stringify(vwBadSa));

  const vwOk = await vertexWif.derive(
    {
      gcpProjectId: 'acme-prod-1234',
      workloadIdentityPool: 'https://iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/nomik/providers/nomik-oidc',
      serviceAccountEmail: 'vertex-runtime@acme-prod-1234.iam.gserviceaccount.com',
    },
    ctx,
  );
  check(`vertex-wif happy path ok=true`, vwOk.ok === true, JSON.stringify(vwOk));
  check(`vertex-wif persists project id`,
    vwOk.ok && vwOk.payload.gcpProjectId === 'acme-prod-1234');
  check(`vertex-wif audience defaults to WIP provider URL`,
    vwOk.ok && vwOk.payload.audience === vwOk.payload.workloadIdentityPool);
  check(`vertex-wif issuerUrl populated by deriver default`,
    vwOk.ok && typeof vwOk.payload.issuerUrl === 'string' && vwOk.payload.issuerUrl.length > 0);
  check(`vertex-wif tierDetected surfaces the project id`,
    vwOk.ok && vwOk.tierDetected === 'GCP: acme-prod-1234');

  if (failures > 0) {
    console.error(`\n❌ credential-derivers FAILED: ${failures} check(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ credential-derivers PASSED: registry + dispatch + input guard + 3-deriver dispatch (OpenAI admin-mint, Anthropic WIF, Vertex WIF) all hold');
}

main().catch((err) => {
  console.error('test crashed:', err);
  process.exit(1);
});
