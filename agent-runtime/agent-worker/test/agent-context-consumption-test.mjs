#!/usr/bin/env node
// Closes docs/specs/SPEC-VS-CODE-GAP.md §"The single biggest hidden fiction":
// D45 prefs are stored, surfaced in WS-WEB, exported and erased, BUT the worker
// (agent-runtime/agent-worker/agent-worker.mjs + persona.mjs) never read them,
// so replies were independent of the operator's detail_level / altitude /
// quiet_hours / autonomy_dial / nudges_opt_in.
//
// This test proves the consumer side:
//   1. loadContextPrefsSync reads env JSON → memory file → null (soft-fail).
//   2. loadContextPrefsHttp returns null unless WORKSPACES_API_URL + token
//      envs are set; with a mock fetch, parses the workspaces-api envelope.
//   3. renderAgentContext, given prefs, appends an explicit CONTEXT block that
//      tells the agent to shape replies (modality / detail_level / altitude /
//      quiet_hours / autonomy_dial / nudges_opt_in each rendered to a directive).
//   4. Without prefs, the system prompt is byte-identical to baseline (no regression).
//
// We test the SYSTEM PROMPT shape (the contract), not the LLM's reply — the LLM
// is trusted to follow explicit system-prompt instructions. Spawning a real
// agent + LLM for assert-shorter-reply is an integration test (live NATS +
// real provider key + cost + flakiness) and out of scope for the CI unit gate.
//
// Pure JS; no DB, no NATS. Fast.
//
// Usage: pnpm --filter @nomik/runtime-agent-worker run test:agent-context-consumption
//
// Relocated 2026-06-16 from packages/platform/test/ (audit §7 C1): the worker's contextPrefs/persona
// moved from sibling .mjs files to src/*.ts, and persona now imports @nomik/agent-engine's dist — so
// the test belongs in the agent-worker suite, whose toolchain builds those deps + runs via tsx.

import { loadContextPrefsSync, loadContextPrefsHttp } from '../src/contextPrefs';
import { renderAgentContext, renderContextPrefs } from '../src/persona';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

const memory = join(tmpdir(), `agent-ctx-test-${process.pid}-${Date.now()}`);
mkdirSync(memory, { recursive: true });
const persona = { name: 'Atlas', role: 'orchestrator' };

// ── renderAgentContext — baseline (no prefs) ───────────────────────────────────
console.log('▶ renderAgentContext — baseline (no prefs)');
const baseline = renderAgentContext({ agentId: 'a1', persona });
check('baseline rendered (non-trivial length)', baseline.length > 500);
check('baseline does NOT include CONTEXT prefs block', !baseline.includes("<operator_context>"));

// Calling without `prefs` (undefined) must equal explicitly passing null/empty:
// the system prompt is byte-identical to before this change. Zero regression.
const explicitNull = renderAgentContext({ agentId: 'a1', persona, prefs: null });
const explicitEmpty = renderAgentContext({ agentId: 'a1', persona, prefs: {} });
check('prefs=undefined === prefs=null (byte-identical)', baseline === explicitNull);
check('prefs={} === baseline (empty prefs add no block)', baseline === explicitEmpty);

// ── renderContextPrefs — every dimension renders a directive ───────────────────
console.log('▶ renderContextPrefs — every dimension');

// modality
check("modality='skim' adds 1–3 sentences directive", /Modality SKIM.*1–3 sentences/.test(renderContextPrefs({ modality: 'skim' })));
check("modality='summary' adds tight-paragraph directive", /Modality SUMMARY.*one tight paragraph/i.test(renderContextPrefs({ modality: 'summary' })));
check("modality='chat' is the default (no directive)", renderContextPrefs({ modality: 'chat' }) === '');

// detail_level
check("detail_level='low' adds high-signal directive", /Detail LOW.*high-signal only/i.test(renderContextPrefs({ detail_level: 'low' })));
check("detail_level='high' adds detail-proactive directive", /Detail HIGH.*proactively/i.test(renderContextPrefs({ detail_level: 'high' })));
check("detail_level='medium' is the default (no directive)", renderContextPrefs({ detail_level: 'medium' }) === '');

// altitude
check("altitude='org' adds outcomes/decisions directive", /Altitude ORG.*outcomes, decisions/i.test(renderContextPrefs({ altitude: 'org' })));
check("altitude='squad' adds squad-level directive", /Altitude SQUAD/i.test(renderContextPrefs({ altitude: 'squad' })));
check("altitude='task' adds exact-step directive", /Altitude TASK/i.test(renderContextPrefs({ altitude: 'task' })));
check("altitude='auto' is the default (no directive)", renderContextPrefs({ altitude: 'auto' }) === '');

// quiet_hours — explicit range + tz must surface so the agent can honor them
const qh = renderContextPrefs({ quiet_hours: [{ start: '22:00', end: '07:00', tz: 'America/New_York' }] });
check('quiet_hours renders explicit range', qh.includes('22:00-07:00') && qh.includes('America/New_York'));
check('quiet_hours tells agent to defer non-urgent', /defer non-urgent/i.test(qh));
check('quiet_hours empty array adds no directive', renderContextPrefs({ quiet_hours: [] }) === '');
check('quiet_hours malformed row is skipped (defensive)', renderContextPrefs({ quiet_hours: [{ start: '22:00' }] }) === '');

// autonomy_dial
check("autonomy_dial='low' says do NOT act without OK", /Autonomy LOW.*do NOT act.*without explicit OK/i.test(renderContextPrefs({ autonomy_dial: 'low' })));
check("autonomy_dial='high' says proceed + announce after", /Autonomy HIGH.*proceed independently/i.test(renderContextPrefs({ autonomy_dial: 'high' })));
check("autonomy_dial='tuned' is the default (no directive)", renderContextPrefs({ autonomy_dial: 'tuned' }) === '');

// nudges_opt_in
check('nudges_opt_in=false says never proactively suggest', /OPTED OUT.*never proactively suggest/i.test(renderContextPrefs({ nudges_opt_in: false })));
check('nudges_opt_in=true adds no directive (default behavior)', renderContextPrefs({ nudges_opt_in: true }) === '');

// Combined — every directive renders together
const combined = renderContextPrefs({
  modality: 'skim',
  detail_level: 'low',
  altitude: 'org',
  quiet_hours: [{ start: '22:00', end: '07:00', tz: 'UTC' }],
  autonomy_dial: 'low',
  nudges_opt_in: false
});
check('combined: all six directives rendered', /Modality SKIM/.test(combined) && /Detail LOW/.test(combined) && /Altitude ORG/.test(combined) && /Quiet hours/.test(combined) && /Autonomy LOW/.test(combined) && /OPTED OUT/.test(combined));

// ── renderAgentContext WITH prefs — system prompt is shaped ────────────────────
console.log('▶ renderAgentContext — with prefs (end-to-end)');
const skimPrompt = renderAgentContext({ agentId: 'a1', persona, prefs: { modality: 'skim' } });
check('skim prompt includes CONTEXT block', skimPrompt.includes("<operator_context>"));
check('skim prompt explicitly tells agent to be terse', /SKIM|1–3 sentences/.test(skimPrompt));
check('skim prompt is longer than baseline (extra block appended)', skimPrompt.length > baseline.length);

// ── loadContextPrefsSync — env > file > null (source order) ────────────────────
console.log('▶ loadContextPrefsSync — source order');
const filePath = join(memory, 'operator-context-prefs.json');
writeFileSync(filePath, JSON.stringify({ altitude: 'org' }));

// env wins over file
const fromEnv = loadContextPrefsSync({
  memory,
  env: { OPERATOR_CONTEXT_PREFS_JSON: JSON.stringify({ modality: 'skim', detail_level: 'low' }) }
});
check('env JSON wins (modality)', fromEnv?.modality === 'skim');
check('env JSON wins (detail_level)', fromEnv?.detail_level === 'low');
check('env JSON wins (file ignored, no altitude)', fromEnv?.altitude === undefined);

// file fallback when no env
const fromFile = loadContextPrefsSync({ memory, env: {} });
check('file read when env absent', fromFile?.altitude === 'org');

// null when no source at all
const empty = loadContextPrefsSync({ memory: join(tmpdir(), `does-not-exist-${process.pid}-${Date.now()}`), env: {} });
check('null when no source', empty === null);

// bad env JSON falls through to file (soft-fail)
const badEnvGoodFile = loadContextPrefsSync({ memory, env: { OPERATOR_CONTEXT_PREFS_JSON: '{not-json' } });
check('bad env JSON falls through to file', badEnvGoodFile?.altitude === 'org');

// arrays/non-objects rejected at normalize boundary
const arrayPayload = loadContextPrefsSync({
  memory: join(tmpdir(), `no-such-${process.pid}-${Date.now()}`),
  env: { OPERATOR_CONTEXT_PREFS_JSON: '[1,2,3]' }
});
check('non-object JSON normalized to null', arrayPayload === null);

// ── loadContextPrefsHttp — null without envs; mock fetch when wired ────────────
console.log('▶ loadContextPrefsHttp — gated by envs');
const httpUnset = await loadContextPrefsHttp({ env: {}, fetchImpl: () => { throw new Error('should not be called'); } });
check('null when WORKSPACES_API_URL absent', httpUnset === null);

const httpPartial = await loadContextPrefsHttp({
  env: { WORKSPACES_API_URL: 'http://x', WORKSPACE_ID: 'w' },
  fetchImpl: () => { throw new Error('should not be called'); }
});
check('null when WORKER_AUTH_TOKEN absent (does not call fetch)', httpPartial === null);

let captured;
const mockFetch = async (url, opts) => {
  captured = { url, opts };
  return { ok: true, json: async () => ({ data: { context_prefs: { modality: 'skim', autonomy_dial: 'high' } } }) };
};
const fetched = await loadContextPrefsHttp({
  env: { WORKSPACES_API_URL: 'http://wapi', WORKER_AUTH_TOKEN: 'tk', WORKSPACE_ID: 'w-1' },
  fetchImpl: mockFetch
});
check('HTTP ok → parsed prefs returned', fetched?.modality === 'skim' && fetched?.autonomy_dial === 'high');
check('HTTP hits the /me/context-prefs route on the workspace', captured?.url === 'http://wapi/v1/workspaces/w-1/members/me/context-prefs');
check('HTTP sends Bearer token', captured?.opts?.headers?.Authorization === 'Bearer tk');

const httpNotOk = await loadContextPrefsHttp({
  env: { WORKSPACES_API_URL: 'http://wapi', WORKER_AUTH_TOKEN: 'tk', WORKSPACE_ID: 'w-1' },
  fetchImpl: async () => ({ ok: false, json: async () => ({}) })
});
check('HTTP !ok → null (soft-fail)', httpNotOk === null);

const httpThrows = await loadContextPrefsHttp({
  env: { WORKSPACES_API_URL: 'http://wapi', WORKER_AUTH_TOKEN: 'tk', WORKSPACE_ID: 'w-1' },
  fetchImpl: async () => { throw new Error('net'); }
});
check('HTTP throw → null (soft-fail)', httpThrows === null);

// HTTP envelope tolerance — bare body shape also accepted
const httpBare = await loadContextPrefsHttp({
  env: { WORKSPACES_API_URL: 'http://wapi', WORKER_AUTH_TOKEN: 'tk', WORKSPACE_ID: 'w-1' },
  fetchImpl: async () => ({ ok: true, json: async () => ({ context_prefs: { altitude: 'squad' } }) })
});
check('HTTP body { context_prefs: {...} } accepted', httpBare?.altitude === 'squad');

// Cleanup
rmSync(memory, { recursive: true, force: true });

console.log(failures === 0
  ? '\n✅ agent context-prefs consumption PASSED — the worker now shapes replies by D45 prefs'
  : `\n❌ ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
