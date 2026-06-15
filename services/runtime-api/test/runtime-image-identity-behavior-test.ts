#!/usr/bin/env tsx
// Behavior-level companion to agent-worker's static `test:runtime-image-identity`
// gate. Static checks catch accidental string deletion; this exercises the
// actual code paths the spec promises:
//   - RuntimeBuildService change-detection (1 emit on first resolve, 0 on
//     no-op, 1 on digest flip, 0 + no throw on missing image)
//   - ActivityTrace.toAgentEvent routing for `runtime_identity` (detail shape)
//
// Pure unit — mock ContainerService.inspectImage; no docker, no NATS, no PG.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RuntimeBuildService } from '../src/infrastructure/messaging/RuntimeBuildService';
import { toAgentEvent } from '../src/infrastructure/messaging/ActivityTrace';
import type { ContainerService, ImageInspectInfo } from '../src/domain/services/ContainerService';
import type { ImageIdentity } from '../src/domain/messaging/AgentProfile';

const LABELS = (semver: string, gitSha: string, builtAt: string): Record<string, string> => ({
  'org.opencontainers.image.version': semver,
  'org.opencontainers.image.revision': gitSha,
  'org.opencontainers.image.created': builtAt,
});

/** Minimal mock — only inspectImage is exercised by RuntimeBuildService. */
function mockContainerService(next: () => ImageInspectInfo | null): ContainerService {
  const stub = (): any => { throw new Error('not implemented for this test'); };
  return {
    createContainer: stub, startContainer: stub, stopContainer: stub, removeContainer: stub,
    inspectContainer: stub, getContainerMetrics: stub, getContainerLogs: stub, listContainers: stub,
    inspectContainerImage: stub,
    inspectImage: async () => next(),
    isContainerRunning: stub, waitForContainer: stub, killContainer: stub, executeCommand: stub,
    createNetwork: stub, removeNetwork: stub, connectContainerToNetwork: stub, disconnectContainerFromNetwork: stub,
    createVolume: stub, removeVolume: stub, listVolumes: stub,
    getDockerInfo: stub, cleanupUnusedResources: stub,
  } as unknown as ContainerService;
}

test('RuntimeBuildService emits change on first non-empty resolve', async () => {
  let events = 0;
  let payload: ImageIdentity | undefined;
  const svc = new RuntimeBuildService(mockContainerService(() => ({
    digest: 'sha256:aaa', imageId: 'sha256:aaa', labels: LABELS('1.2.3', 'abc1234', '2026-05-25T10:00:00Z'), entrypoint: ['/init'],
  })));
  svc.on('change', (next: ImageIdentity) => { events++; payload = next; });
  const result = await svc.refresh();
  assert.equal(events, 1, 'first refresh must fire change exactly once');
  assert.equal(payload?.semver, '1.2.3');
  assert.equal(payload?.gitSha, 'abc1234');
  assert.equal(payload?.builtAt, '2026-05-25T10:00:00Z');
  assert.equal(payload?.digest, 'sha256:aaa');
  assert.equal(result?.digest, 'sha256:aaa');
  assert.deepEqual(svc.getLatestImage(), payload);
});

test('RuntimeBuildService does NOT re-emit on no-op refresh (same digest)', async () => {
  let events = 0;
  const svc = new RuntimeBuildService(mockContainerService(() => ({
    digest: 'sha256:aaa', imageId: 'sha256:aaa', labels: LABELS('1.0.0', 'aaa', '2026-01-01T00:00:00Z'), entrypoint: ['/init'],
  })));
  svc.on('change', () => { events++; });
  await svc.refresh(); // first → emit
  await svc.refresh(); // same digest → no emit
  await svc.refresh(); // same digest → no emit
  assert.equal(events, 1, 'change must fire exactly once for an unchanging digest');
});

test('RuntimeBuildService re-emits when the digest flips', async () => {
  let events = 0;
  let last: ImageIdentity | undefined;
  let digestSeq = ['sha256:aaa', 'sha256:aaa', 'sha256:bbb'];
  const svc = new RuntimeBuildService(mockContainerService(() => {
    const d = digestSeq.shift() ?? 'sha256:zzz';
    return { digest: d, imageId: d, labels: LABELS('1.0.0', d.slice(7, 14), '2026-01-01T00:00:00Z'), entrypoint: ['/init'] };
  }));
  svc.on('change', (next: ImageIdentity) => { events++; last = next; });
  await svc.refresh(); // first emit
  await svc.refresh(); // no-op
  await svc.refresh(); // digest flips → emit
  assert.equal(events, 2, 'change must fire on each distinct digest');
  assert.equal(last?.digest, 'sha256:bbb');
});

test('RuntimeBuildService is silent + non-throwing when the image is absent', async () => {
  let events = 0;
  const svc = new RuntimeBuildService(mockContainerService(() => null));
  svc.on('change', () => { events++; });
  const result = await svc.refresh();
  assert.equal(result, undefined);
  assert.equal(events, 0, 'no change event when the image is not present locally');
  assert.equal(svc.getLatestImage(), undefined);
});

test('RuntimeBuildService is an EventEmitter (multi-listener subscription)', async () => {
  let aHits = 0, bHits = 0;
  const svc = new RuntimeBuildService(mockContainerService(() => ({
    digest: 'sha256:cafe', imageId: 'sha256:cafe', labels: LABELS('2.0.0', 'cafe', '2026-05-25T11:00:00Z'), entrypoint: ['/init'],
  })));
  svc.on('change', () => { aHits++; });
  svc.on('change', () => { bHits++; });
  await svc.refresh();
  assert.equal(aHits, 1);
  assert.equal(bHits, 1);
  // EventEmitter contract — used in DI for multi-consumer wiring.
  assert.ok(svc instanceof EventEmitter, 'RuntimeBuildService must extend EventEmitter');
});

test('toAgentEvent routes runtime_identity with the three fields in detail', () => {
  const e = toAgentEvent({
    t: '2026-05-25T12:00:00Z',
    agent: 'atlas',
    event: 'runtime_identity',
    semver: '0.1.0',
    gitSha: '4bee3e6',
    builtAt: '2026-05-25T16:50:00Z',
  });
  assert.equal(e.kind, 'activity');
  assert.equal(e.agentId, 'atlas');
  assert.equal(e.event, 'runtime_identity');
  assert.deepEqual(e.detail, { semver: '0.1.0', gitSha: '4bee3e6', builtAt: '2026-05-25T16:50:00Z' });
});

test('toAgentEvent leaves detail undefined for unrelated events (no leak)', () => {
  const e = toAgentEvent({
    t: '2026-05-25T12:00:00Z',
    agent: 'atlas',
    event: 'inbox_recv',
    from: 'operator',
    content: 'hi',
  });
  assert.deepEqual(e.detail, { from: 'operator', content: 'hi' });
  // The runtime_identity-only fields must NOT leak into other event types' detail.
  assert.ok(!('semver' in (e.detail as Record<string, unknown>)));
});

test('parseActivityLine round-trips sandboxId on runtime_identity (worker → host wire)', async () => {
  const { parseActivityLine } = await import('../src/infrastructure/messaging/ActivityTrace');
  const ndjson = JSON.stringify({
    t: '2026-05-25T17:32:35.814Z',
    agent: 'cd99fed8-b1cd-4d99-9782-4c7d8fda723a',
    event: 'runtime_identity',
    sandboxId: '47d9dfeb-5102-4ad9-877f-0219cb3a027f',
    semver: '0.1.0',
    gitSha: '09bb4c5',
    builtAt: '2026-05-25T17:25:10Z',
  });
  const we = parseActivityLine(ndjson);
  assert.ok(we, 'must parse');
  assert.equal(we!.sandboxId, '47d9dfeb-5102-4ad9-877f-0219cb3a027f');
  assert.equal(we!.semver, '0.1.0');
  assert.equal(we!.gitSha, '09bb4c5');
});
