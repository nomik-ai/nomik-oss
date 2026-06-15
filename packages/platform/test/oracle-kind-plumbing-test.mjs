// ORACLE kind plumbing — source-contract regression gate.
//
// Successor to the 2026-05-24 `sessionType` plumbing gate (see
// docs/qa-reports/post-fix/ORACLE-SESSIONTYPE-validation.md): ORACLE-UNIFICATION
// (2026-06-03, §5 P3+P4) replaced the threaded `sessionType` param with the
// canonical `kind` ('oracle' | 'specialist') end-to-end. The regression CLASS is
// unchanged — anyone dropping the param at any of the 4 chain sites silently
// turns every Oracle session into a 'specialist' that dies on the fleetDormant
// gate ("no oracle in the workspace", the original operator report). The
// original gate's test file was lost uncommitted; this is its faithful
// reconstruction against the modern contract.
//
// Pure file-read; no infra; <100ms.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..', '..', '..');
const read = (rel) => readFileSync(resolve(REPO_ROOT, rel), 'utf8');

const START_AGENT = 'services/agents-api/src/application/usecases/StartAgentUseCase.ts';
const RUNTIME_CLIENT = 'services/agents-api/src/infrastructure/http/RuntimeApiClient.ts';
const S2S_ROUTES = 'services/runtime-api/src/presentation/routes/s2sRoutes.ts';
const CREATE_SESSION = 'services/runtime-api/src/application/usecases/CreateSession/CreateSessionUseCase.ts';

test('1. StartAgentUseCase derives kind from agent.kind === \'oracle\'', () => {
  const src = read(START_AGENT);
  assert.ok(
    /const kind: 'oracle' \| 'specialist' = agent\.kind === 'oracle'/.test(src),
    `${START_AGENT} must derive the canonical kind from agent.kind === 'oracle'`,
  );
});

test('2. StartAgentUseCase passes kind into runtimeApi.createSession', () => {
  const src = read(START_AGENT);
  const call = src.slice(src.indexOf('createSession('));
  assert.ok(call.length > 14, `${START_AGENT} must call runtimeApi.createSession`);
  assert.ok(
    /\bkind\b\s*[,:}]/.test(call.slice(0, 600)),
    `${START_AGENT} must pass kind in the createSession params`,
  );
});

test('3. RuntimeApiClient.createSession accepts kind in its params type', () => {
  const src = read(RUNTIME_CLIENT);
  assert.ok(
    src.includes("kind?: 'oracle' | 'specialist'"),
    `${RUNTIME_CLIENT} createSession params must accept kind?: 'oracle' | 'specialist'`,
  );
});

test('4. RuntimeApiClient forwards kind: params.kind in the HTTP body', () => {
  const src = read(RUNTIME_CLIENT);
  assert.ok(
    src.includes('kind: params.kind'),
    `${RUNTIME_CLIENT} must forward kind: params.kind to runtime-api`,
  );
});

test('5. s2sRoutes copies kind: req.body.kind into the create request', () => {
  const src = read(S2S_ROUTES);
  assert.ok(
    src.includes('kind: req.body.kind'),
    `${S2S_ROUTES} must thread kind: req.body.kind into createRequest`,
  );
});

test('6. CreateSessionUseCase resolves the canonical kind from request.kind', () => {
  const src = read(CREATE_SESSION);
  assert.ok(
    /const kind: 'oracle' \| 'specialist' = request\.kind === 'oracle'/.test(src),
    `${CREATE_SESSION} must resolve kind from request.kind === 'oracle'`,
  );
});

test('7. CreateSessionUseCase gates fleetDormant on specialists only + branches oracle', () => {
  const src = read(CREATE_SESSION);
  // The specialist-only fleet-status gate is the requiresFleetStatusGate(kind, engine) helper
  // (next-UX P4 frame 22 A3c): it returns `kind === 'specialist'` (and excludes external-brain
  // specialists), so an oracle session never reaches fleetDormant.
  assert.ok(
    /function requiresFleetStatusGate[\s\S]*?return\s+kind === 'specialist'/.test(src),
    'requiresFleetStatusGate must encode the specialist-only condition',
  );
  const specialistGate = src.indexOf('if (requiresFleetStatusGate(');
  const fleetDormant = src.indexOf('fleetDormant(');
  assert.ok(specialistGate !== -1, 'fleetDormant must be guarded by requiresFleetStatusGate(...)');
  assert.ok(
    fleetDormant > specialistGate,
    'fleetDormant must fire inside the specialist-only gate — an oracle session must never hit it',
  );
  assert.ok(
    src.includes("kind === 'oracle'"),
    'an oracle-kind branch must exist (oracle env/identity handling)',
  );
});
