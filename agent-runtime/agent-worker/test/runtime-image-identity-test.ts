#!/usr/bin/env tsx
// Layer A — test:runtime-image-identity. The image-versioning gate: locks the
// AGENT-RUNTIME-IMAGE-VERSIONING.md contract across the build pipeline, the
// in-container worker, runtime-api's capture, and the read-shape that workspace-web
// and console-web consume. Static-only (no docker required) — the actual image
// build is exercised by scripts/agents/rebuild-recreate.sh; this gate is the
// fast CI-friendly equivalent.
//
// Eight properties from the spec §12 mapped here:
//   1. Build identity present       — Dockerfile + rebuild-recreate.sh static checks
//   2. Worker self-reports on boot  — agent-worker.ts emits runtime_identity before worker_start
//   3. runtime-api capture on create — CreateSessionUseCase.ts invokes captureImageIdentity in all 3 paths
//   4. Label/env equality           — same build-args drive Dockerfile LABEL + ENV (structural)
//   5. Profile projection           — AgentProfile.runtime gains image / latestImage / isLatest
//   6. Drift detection              — RuntimeBuildService + latest_image_updated event present
//   7. Idempotency on worker restart — runtime_identity emitted from a single boot site (no second emit path)
//   8. Realtime delivery            — workspace-web ActivityEvent + types extended with the new fields

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string): string => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const includes = (rel: string, needle: string): boolean => read(rel).includes(needle);

const DOCKERFILE = 'infra/docker/Dockerfile.sandbox';
const REBUILD = 'scripts/agents/rebuild-recreate.sh';
const WORKER = 'agent-runtime/agent-worker/src/agent-worker.ts';
const USE_CASE = 'services/runtime-api/src/application/usecases/CreateSession/CreateSessionUseCase.ts';
const ACTIVITY_TRACE = 'services/runtime-api/src/infrastructure/messaging/ActivityTrace.ts';
const AGENT_PROFILE = 'services/runtime-api/src/domain/messaging/AgentProfile.ts';
const AGENT_EVENT = 'services/runtime-api/src/domain/messaging/AgentEvent.ts';
const SANDBOX = 'services/runtime-api/src/domain/entities/Sandbox.ts';
const BUILD_SVC = 'services/runtime-api/src/infrastructure/messaging/RuntimeBuildService.ts';
const NATS_GATEWAY = 'services/runtime-api/src/infrastructure/messaging/NatsAgentMessagingGateway.ts';
// The activity-tap event-shape check moved out of the gateway into its own subscriber as part of
// the messaging-infrastructure cleanup (MESSAGING-INFRASTRUCTURE-CLEANUP.md). The mismatch handler
// definition stays in the gateway (it owns the agent-event emit), but the event-name guard is here.
const ACTIVITY_TAP = 'services/runtime-api/src/infrastructure/messaging/ActivityTapSubscriber.ts';
const DI_CONTAINER = 'services/runtime-api/src/infrastructure/container/Container.ts';
const S2S_ROUTES = 'services/runtime-api/src/presentation/routes/s2sRoutes.ts';
const AGENTS_API_CLIENT = 'services/agents-api/src/infrastructure/http/RuntimeApiClient.ts';
const AGENTS_API_CONTROLLER = 'services/agents-api/src/presentation/controllers/AgentController.ts';
const AGENTS_API_ROUTES = 'services/agents-api/src/presentation/routes/agentRoutes.ts';
// Agent build/config moved into workspace-web (features/agents/manage) when
// console-web was retired; the consts keep their names but point there now.
const CONSOLE_API = 'apps/workspace-web/src/features/agents/manage/api/agentApi.ts';
const WS_TYPES = 'apps/workspace-web/src/features/agents/types.ts';
const WS_DASH_TYPES = 'apps/workspace-web/src/features/agents/dashboardTypes.ts';
const CONSOLE_DETAIL = 'apps/workspace-web/src/features/agents/manage/pages/AgentDetail.tsx';

test('property 1: Dockerfile bakes the three build-args via LABEL + ENV', () => {
  const df = read(DOCKERFILE);
  for (const arg of ['ARG AGENT_RUNTIME_SEMVER', 'ARG AGENT_RUNTIME_GIT_SHA', 'ARG AGENT_RUNTIME_BUILT_AT']) {
    assert.ok(df.includes(arg), `Dockerfile missing ${arg}`);
  }
  for (const label of [
    'LABEL org.opencontainers.image.version=',
    'LABEL org.opencontainers.image.revision=',
    'LABEL org.opencontainers.image.created=',
  ]) {
    assert.ok(df.includes(label), `Dockerfile missing ${label}`);
  }
  // ENV must export the three vars so the worker can read them at boot.
  assert.match(df, /ENV[\s\S]{0,200}AGENT_RUNTIME_SEMVER=/, 'Dockerfile missing AGENT_RUNTIME_SEMVER ENV export');
  assert.match(df, /ENV[\s\S]{0,200}AGENT_RUNTIME_GIT_SHA=/, 'Dockerfile missing AGENT_RUNTIME_GIT_SHA ENV export');
  assert.match(df, /ENV[\s\S]{0,200}AGENT_RUNTIME_BUILT_AT=/, 'Dockerfile missing AGENT_RUNTIME_BUILT_AT ENV export');
});

test('property 1b: rebuild-recreate.sh passes the three build-args + dual-tags the image', () => {
  const sh = read(REBUILD);
  assert.ok(sh.includes('--build-arg AGENT_RUNTIME_SEMVER='), 'rebuild script missing SEMVER build-arg');
  assert.ok(sh.includes('--build-arg AGENT_RUNTIME_GIT_SHA='), 'rebuild script missing GIT_SHA build-arg');
  assert.ok(sh.includes('--build-arg AGENT_RUNTIME_BUILT_AT='), 'rebuild script missing BUILT_AT build-arg');
  assert.ok(sh.includes('-t "$SHA_TAG"'), 'rebuild script missing :${SHA} dual-tag');
});

test('property 1c: rebuild-recreate.sh POSTs to /runtime/build/refresh after a successful build', () => {
  const sh = read(REBUILD);
  assert.ok(
    sh.includes('/api/sandbox/runtime/build/refresh'),
    'rebuild script must notify runtime-api so the drift surface flips outdated badges fleet-wide'
  );
});

test('property 2: agent-worker emits runtime_identity BEFORE worker_start', () => {
  const w = read(WORKER);
  assert.ok(
    w.includes("process.env.AGENT_RUNTIME_SEMVER") &&
    w.includes("process.env.AGENT_RUNTIME_GIT_SHA") &&
    w.includes("process.env.AGENT_RUNTIME_BUILT_AT"),
    'agent-worker must read AGENT_RUNTIME_* env vars on boot'
  );
  const identityIdx = w.indexOf("event: 'runtime_identity'");
  const startIdx = w.indexOf("event: 'worker_start'");
  assert.ok(identityIdx > 0, 'agent-worker must emit runtime_identity');
  assert.ok(startIdx > 0, 'agent-worker must emit worker_start');
  assert.ok(
    identityIdx < startIdx,
    'runtime_identity MUST be emitted before worker_start so runtime-api sees the identity before the first turn'
  );
});

test('property 3: CreateSessionUseCase calls captureImageIdentity in all 3 container-create paths', () => {
  const u = read(USE_CASE);
  // Exactly 3 invocation sites (new sandbox, recreate-vanished, restart-stopped) per spec §6.1.
  const matches = u.match(/this\.captureImageIdentity\(/g) ?? [];
  assert.equal(matches.length, 3, `expected captureImageIdentity invoked at all 3 paths; saw ${matches.length}`);
  assert.ok(u.includes('private async captureImageIdentity'), 'captureImageIdentity helper must be defined');
});

test('property 4: ActivityTrace.toAgentEvent routes runtime_identity with the three fields in detail', () => {
  const a = read(ACTIVITY_TRACE);
  // Emit site uses the RUNTIME_IMAGE_EVENT.IDENTITY constant (typo-safe).
  assert.ok(
    a.includes('e.event === RUNTIME_IMAGE_EVENT.IDENTITY') &&
    a.includes('semver: e.semver') &&
    a.includes('gitSha: e.gitSha') &&
    a.includes('builtAt: e.builtAt'),
    'toAgentEvent must surface the three identity fields in the AgentEvent detail'
  );
});

test('property 5: AgentProfile.runtime exposes image / latestImage / isLatest (read-shape)', () => {
  const p = read(AGENT_PROFILE);
  assert.ok(p.includes('export interface ImageIdentity'), 'AgentProfile must export ImageIdentity');
  assert.ok(p.includes('image?: ImageIdentity'), 'AgentRuntimeInfo must carry image');
  assert.ok(p.includes('latestImage?: ImageIdentity'), 'AgentRuntimeInfo must carry latestImage (drift target)');
  assert.ok(p.includes('isLatest?: boolean'), 'AgentRuntimeInfo must carry isLatest (drift flag)');
});

test('property 5b: Sandbox entity carries imageIdentity (persisted via migration 008)', () => {
  const s = read(SANDBOX);
  assert.ok(s.includes('markImageIdentity('), 'Sandbox must accept markImageIdentity()');
  assert.ok(s.includes('get imageIdentity'), 'Sandbox must expose imageIdentity getter');
  // Migration 008 must exist + add the column.
  const m = read('services/runtime-api/migrations/008_sandbox_image_identity.js');
  assert.ok(m.includes('image_identity JSONB'), 'migration 008 must add image_identity JSONB column');
});

test('property 6: drift cache + latest_image_updated event are wired (EventEmitter pattern)', () => {
  const b = read(BUILD_SVC);
  assert.ok(b.includes('class RuntimeBuildService extends EventEmitter implements LatestImageProvider'), 'RuntimeBuildService must extend EventEmitter (clean multi-listener DI)');
  assert.ok(b.includes('async refresh(): Promise<ImageIdentity | undefined>'), 'refresh() must inspect $AGENT_RUNTIME_IMAGE');
  assert.ok(b.includes("this.emit('change'"), "RuntimeBuildService must emit 'change' on digest flip");

  const g = read(NATS_GATEWAY);
  assert.ok(g.includes('broadcastLatestImageUpdated('), 'gateway must expose broadcastLatestImageUpdated');
  assert.ok(g.includes('RUNTIME_IMAGE_EVENT.LATEST_UPDATED'), 'broadcast must use the locked constant (not a string literal)');

  const di = read(DI_CONTAINER);
  assert.ok(di.includes("runtimeBuildService.on('change'"), 'DI must subscribe via on() (not setOnChange mutation)');
  assert.ok(di.includes('setInterval(() => { void runtimeBuildService.refresh()'), 'DI must schedule periodic refresh so drift auto-detects in dev');
});

test('property 6b: AgentEvent exports locked event-name constants', () => {
  const e = read(AGENT_EVENT);
  assert.ok(e.includes("IDENTITY: 'runtime_identity'"), 'RUNTIME_IMAGE_EVENT.IDENTITY constant must exist');
  assert.ok(e.includes("IDENTITY_MISMATCH: 'runtime_identity_mismatch'"), 'RUNTIME_IMAGE_EVENT.IDENTITY_MISMATCH constant must exist');
  assert.ok(e.includes("LATEST_UPDATED: 'latest_image_updated'"), 'RUNTIME_IMAGE_EVENT.LATEST_UPDATED constant must exist');
  assert.ok(e.includes('export type RuntimeImageEventName'), 'union type must be exported for emit-site type narrowing');
});

test('property 6c: runtime_identity_mismatch handler is wired in the activity tap', () => {
  const g = read(NATS_GATEWAY);
  assert.ok(g.includes('assertImageIdentityMatch('), 'gateway must define the mismatch handler');
  assert.ok(g.includes('RUNTIME_IMAGE_EVENT.IDENTITY_MISMATCH'), 'mismatch handler must emit the locked event name');
  // Event-shape guard lives in the extracted ActivityTapSubscriber after the messaging cleanup;
  // the gateway injects assertImageIdentityMatch as a callback (see the gateway's `new ActivityTapSubscriber(...)`).
  assert.ok(g.includes('new ActivityTapSubscriber('), 'gateway must wire the activity tap subscriber');
  const tap = read(ACTIVITY_TAP);
  assert.ok(tap.includes('we.event === RUNTIME_IMAGE_EVENT.IDENTITY'), 'activity tap must trigger the handler on runtime_identity events');
});

test('property 7: runtime_identity is emitted from a SINGLE boot site (idempotent across restart)', () => {
  const w = read(WORKER);
  const emits = w.match(/event:\s*'runtime_identity'/g) ?? [];
  assert.equal(emits.length, 1, `runtime_identity must be emitted exactly once in the worker; saw ${emits.length} sites`);
});

test('property 7b: worker emits sandboxId in runtime_identity (exact-row lookup on host)', () => {
  const w = read(WORKER);
  assert.ok(
    w.includes('process.env.SANDBOX_ID') &&
    w.includes('sandboxId: RUNTIME_SANDBOX_ID'),
    'worker must read SANDBOX_ID env and include it in the runtime_identity payload'
  );
  const g = read(NATS_GATEWAY);
  assert.ok(
    g.includes('we.sandboxId') && g.includes('findById(createSandboxId(we.sandboxId))'),
    'mismatch handler must use sandboxId for an exact findById lookup before falling back to findByAgentId'
  );
});

test('property 9: agents-api proxies the runtime snapshot (closes the console-web bypass)', () => {
  const s2s = read(S2S_ROUTES);
  assert.ok(
    s2s.includes('/agents/:agentId/runtime-snapshot'),
    's2sRoutes must expose the runtime-snapshot s2s endpoint'
  );
  assert.ok(
    s2s.includes('messaging.getAgentProfile') && s2s.includes('runtime: profile.runtime'),
    's2s handler must read getAgentProfile and project only the runtime slice'
  );

  const client = read(AGENTS_API_CLIENT);
  assert.ok(
    client.includes('getRuntimeSnapshot(agentId: string)') && client.includes('runtime-snapshot'),
    'RuntimeApiClient must expose getRuntimeSnapshot that hits the s2s endpoint'
  );
  assert.ok(
    client.includes('READ_TIMEOUT_MS') && client.includes('signal: AbortSignal.timeout(READ_TIMEOUT_MS)'),
    'getRuntimeSnapshot must use the short READ_TIMEOUT_MS (UI poll), not the 30s session-create timeout'
  );

  const ctrl = read(AGENTS_API_CONTROLLER);
  assert.ok(
    ctrl.includes('async getAgentRuntime(') && ctrl.includes('this.runtimeApiClient'),
    'AgentController must expose getAgentRuntime that proxies via RuntimeApiClient'
  );
  // Must hit the RLS-scoped existence check before exposing any runtime info.
  assert.ok(
    /async getAgentRuntime[\s\S]{0,2000}agentRepository\.findById/.test(ctrl),
    'getAgentRuntime must RLS-check agent existence before returning runtime info'
  );

  const routes = read(AGENTS_API_ROUTES);
  assert.ok(
    routes.includes("'/:id/runtime'") && routes.includes('getAgentRuntime'),
    'agents-api routes must register GET /:id/runtime → getAgentRuntime'
  );

  const consoleApi = read(CONSOLE_API);
  assert.ok(
    consoleApi.includes('agentApiClient.get(`/api/agents/${id}/runtime`)'),
    'console-web must route through agents-api (NOT runtimeApiClient direct)'
  );
  assert.ok(
    !/runtimeApiClient\.get\(`\/api\/sandbox\/agents/.test(consoleApi),
    'console-web must NOT bypass agents-api with a direct runtime-api call'
  );
});

test('property 10: runtime-build cache has a periodic refresh + the change-detection contract', () => {
  const di = read(DI_CONTAINER);
  assert.ok(
    di.includes('setInterval(() => { void runtimeBuildService.refresh()'),
    'DI must schedule periodic refresh so dev rebuilds flip the drift badge without auth'
  );
  assert.ok(
    di.includes('refreshInterval.unref?'),
    'the interval must be un-ref\'d so it never blocks process exit'
  );
});

test('property 8: workspace-web + console-web types extended for the realtime surface', () => {
  const wt = read(WS_TYPES);
  assert.ok(wt.includes("'runtime_identity'"), 'workspace-web ActivityEvent.event must include runtime_identity');
  assert.ok(wt.includes('semver?: string'), 'workspace-web ActivityEvent must carry semver');
  assert.ok(wt.includes('gitSha?: string'), 'workspace-web ActivityEvent must carry gitSha');
  assert.ok(wt.includes('builtAt?: string'), 'workspace-web ActivityEvent must carry builtAt');
  const dt = read(WS_DASH_TYPES);
  assert.ok(dt.includes('export interface ImageIdentity'), 'workspace-web dashboardTypes must export ImageIdentity');
  assert.ok(dt.includes('image?: ImageIdentity'), 'workspace-web AgentProfile.runtime must carry image');
  assert.ok(dt.includes('isLatest?: boolean'), 'workspace-web AgentProfile.runtime must carry isLatest');
  const cd = read(CONSOLE_DETAIL);
  assert.ok(cd.includes('agent-runtime-snapshot'), 'console-web AgentDetail must query the runtime snapshot');
  assert.ok(cd.includes('runtime.isLatest === false'), 'console-web AgentDetail must render the outdated state');
});
