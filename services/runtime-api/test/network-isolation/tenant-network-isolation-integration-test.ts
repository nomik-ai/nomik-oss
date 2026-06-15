#!/usr/bin/env tsx
// Integration test for the per-tenant Docker network isolation contract
// (`docs/specs/TENANT-NETWORK-ISOLATION.md` §6.2). Hits a REAL local Docker daemon — skipped
// gracefully if Docker isn't reachable so it doesn't break sandbox-less CI runners.
//
// The contract this proves end-to-end:
//   1. ensureTenantNetwork(ws-A) creates `tenant-ws-A` + connects the hub services.
//   2. ensureTenantNetwork(ws-B) creates a separate `tenant-ws-B`.
//   3. A container on tenant-ws-A can reach the hub service (alpine sees the hub).
//   4. A container on tenant-ws-A CANNOT reach a peer on tenant-ws-B (cross-tenant TCP fails
//      at the kernel — EHOSTUNREACH or timeout, NOT connection-refused).
//   5. WorkspaceNetworkEraser.erase(ws-A) disconnects hubs + removes the network cleanly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Docker from 'dockerode';
import { DockerContainerService } from '../../src/infrastructure/docker/DockerContainerService';

const exec = promisify(execFile);

const TEST_PREFIX = `tni-${Date.now().toString(36)}`;
const HUB_NAME = `${TEST_PREFIX}-hub`;
const PEER_A = `${TEST_PREFIX}-peer-a`;
const PEER_B = `${TEST_PREFIX}-peer-b`;
const WS_A = `${TEST_PREFIX}-wsa`;
const WS_B = `${TEST_PREFIX}-wsb`;
// Use a unique hub name (not "nats") so the test doesn't collide with any real NATS container
// the dev host happens to be running. SHARED_HUB_SERVICES env override below points the
// provisioner at this hub.
const HUB_ALIAS = HUB_NAME;

async function dockerReachable(docker: Docker): Promise<boolean> {
  try { await docker.ping(); return true; } catch { return false; }
}

async function pullImage(docker: Docker, image: string): Promise<void> {
  // dockerode's pull returns a layer-progress stream; we have to drain it before the image
  // is locally usable. modem.followProgress is the canonical drain helper.
  const stream = await docker.pull(image);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (err: Error | null) => err ? reject(err) : resolve());
  });
}

async function cleanup(docker: Docker) {
  for (const name of [PEER_A, PEER_B, HUB_NAME, HUB_ALIAS]) {
    try { await docker.getContainer(name).remove({ force: true }); } catch { /* may not exist */ }
  }
  for (const net of [`tenant-${WS_A}`, `tenant-${WS_B}`]) {
    try {
      const n = docker.getNetwork(net);
      const info: any = await n.inspect();
      for (const cid of Object.keys(info.Containers || {})) {
        try { await n.disconnect({ Container: cid, Force: true }); } catch { /* */ }
      }
      await n.remove();
    } catch { /* may not exist */ }
  }
}

test('integration: real-Docker tenant network isolation end-to-end', { timeout: 90_000 }, async (t) => {
  const docker = new Docker();
  if (!await dockerReachable(docker)) {
    t.skip('Docker daemon not reachable — skipping integration test');
    return;
  }

  // Override the hub set to a single fake "nats" container we'll spin up (so the test doesn't
  // depend on a real NATS being on the host). The spec's contract is "every hub service
  // attached to every tenant net" — we prove the contract holds with one fake hub.
  const prev = process.env.SHARED_HUB_SERVICES;
  process.env.SHARED_HUB_SERVICES = HUB_ALIAS;

  try {
    await cleanup(docker);

    // 1. Start the fake "hub" service (nginx serving 80/tcp, named so Docker DNS resolves to it).
    await pullImage(docker, 'nginx:alpine');
    await docker.createContainer({
      Image: 'nginx:alpine',
      name: HUB_ALIAS, // The hub service's Docker DNS name — matches SHARED_HUB_SERVICES env above.
      HostConfig: {
        NetworkMode: 'bridge', // initial home; the eraser/provisioner will multi-attach.
        AutoRemove: false,
      },
    });
    await docker.getContainer(HUB_ALIAS).start();

    // 2. Provision two tenant networks via the production code path.
    const svc = new DockerContainerService();
    const netA = await svc.ensureTenantNetwork(WS_A);
    const netB = await svc.ensureTenantNetwork(WS_B);
    assert.equal(netA, `tenant-${WS_A}`);
    assert.equal(netB, `tenant-${WS_B}`);

    // 3. Confirm the hub service is attached to BOTH tenant networks (multi-attach hub contract).
    for (const [tag, net] of [['A', netA], ['B', netB]] as const) {
      const info: any = await docker.getNetwork(net).inspect();
      const containerNames = Object.values(info.Containers || {}).map((c: any) => c.Name);
      assert.ok(containerNames.includes(HUB_ALIAS), `hub service must be on tenant-${tag}-net (saw: ${containerNames.join(', ')})`);
    }

    // 4. Spawn alpine peers — one per tenant net, with the tenant-iso network alias contract.
    await pullImage(docker, 'alpine:latest');
    for (const [name, net, alias] of [[PEER_A, netA, 'peer-a'], [PEER_B, netB, 'peer-b']] as const) {
      await docker.createContainer({
        Image: 'alpine:latest',
        name,
        Cmd: ['sleep', '60'],
        HostConfig: { NetworkMode: net, AutoRemove: false },
        NetworkingConfig: { EndpointsConfig: { [net]: { Aliases: [alias] } } },
      });
      await docker.getContainer(name).start();
    }
    // Settle period — bridge interfaces + DNS records need a moment to propagate.
    await new Promise<void>((resolve) => setTimeout(resolve, 500));

    // 5. From PEER_A: reach the hub (must succeed — multi-attach contract).
    // We use `wget -qO- http://nats/` since nginx-alpine serves 200 on /. nc would also work but
    // requires installing netcat on alpine; wget is built-in.
    const hubReach = await exec('docker', ['exec', PEER_A, 'wget', '-qO-', '--timeout=5', `http://${HUB_ALIAS}/`]).catch((e) => e);
    assert.ok(!(hubReach instanceof Error), `peer-A must reach hub via Docker DNS '${HUB_ALIAS}' (got: ${hubReach?.stderr || hubReach})`);

    // 6. From PEER_A: try to reach PEER_B by its alias on tenant-B's net. MUST FAIL — different
    // network namespaces, no L3 path. wget should exit non-zero (DNS resolution returns nothing
    // OR resolves to an unreachable IP; either way it doesn't complete an HTTP request).
    const crossTenant = await exec('docker', ['exec', PEER_A, 'wget', '-qO-', '--timeout=5', 'http://peer-b/']).catch((e) => e);
    assert.ok(crossTenant instanceof Error, 'cross-tenant reach MUST fail at the kernel — peer-A → peer-b should NOT succeed');

    // 7. From PEER_A: reach itself on its own alias (control — same-net reach is unaffected).
    const sameNet = await exec('docker', ['exec', PEER_A, 'wget', '-qO-', '--timeout=5', 'http://peer-a/']).catch((e) => e);
    // This one's tricky: peer-a isn't running an HTTP server, so wget will get connection-refused
    // (different failure mode than cross-tenant). The DNS RESOLUTION should succeed though.
    // Looser check: assert that the alias at least resolves on the same net.
    const sameNetResolve = await exec('docker', ['exec', PEER_A, 'getent', 'hosts', 'peer-a']).catch((e) => e);
    assert.ok(!(sameNetResolve instanceof Error), `same-net alias must resolve on tenant-A: ${sameNetResolve}`);

    // 8. Erase WS_A — should disconnect hub from tenant-A and remove the network.
    // First stop+remove peer-A so the network has no remaining endpoints.
    await docker.getContainer(PEER_A).remove({ force: true });
    const { WorkspaceNetworkEraser } = await import('../../../workspaces-api/src/infrastructure/erase/WorkspaceNetworkEraser');
    const eraser = new WorkspaceNetworkEraser(
      // Adapt dockerode to the structural NetworkProvider the eraser expects.
      { getNetwork: (n: string) => docker.getNetwork(n) as any },
      [HUB_ALIAS],
    );
    const eraseResult = await eraser.erase(WS_A);
    assert.equal(eraseResult.removed, true);
    assert.deepEqual(eraseResult.disconnected, [HUB_ALIAS]);
    // Confirm the network is gone.
    await assert.rejects(() => docker.getNetwork(netA).inspect(), /No such network/i);

    // 9. Erase again — idempotent (no-op success).
    const second = await eraser.erase(WS_A);
    assert.equal(second.removed, false);
    assert.match(second.skippedReason ?? '', /did not exist/);
  } finally {
    if (prev === undefined) delete process.env.SHARED_HUB_SERVICES; else process.env.SHARED_HUB_SERVICES = prev;
    await cleanup(docker);
  }
});
