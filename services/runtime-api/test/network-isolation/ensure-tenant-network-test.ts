#!/usr/bin/env tsx
// Unit coverage for DockerContainerService.ensureTenantNetwork — the per-tenant Docker bridge
// provisioner introduced by `docs/specs/TENANT-NETWORK-ISOLATION.md`. We exercise the public
// behavior (idempotency, mutex, fail-loud) against a stub Docker handle, NOT a real daemon —
// real-Docker behavior is verified by the integration test (test/network-isolation/
// tenant-network-isolation-integration-test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DockerContainerService } from '../../src/infrastructure/docker/DockerContainerService';

// ── Stub dockerode handle ────────────────────────────────────────────────────────────────────
type FakeNet = {
  inspectCalls: number;
  inspectImpl?: () => Promise<unknown>;
  connectCalls: Array<{ Container: string }>;
  connectImpl?: (opts: { Container: string }) => Promise<unknown>;
};
function fakeDocker(
  initialNetworks: Record<string, FakeNet> = {},
  /** Hub container resolution map: literal name → fake container record. Used by getContainer
   *  (literal-name path) AND listContainers (label-based path). Default: every hub service is a
   *  literal-name container (mimics dev compose where docker-compose.yml has `container_name:`). */
  hubResolution: Record<string, { id: string; mode: 'literal' | 'coolify-label' | 'compose-label' | 'missing' }> = {
    nats: { id: 'cid-nats', mode: 'literal' },
    'preview-proxy': { id: 'cid-preview-proxy', mode: 'literal' },
    'runtime-api': { id: 'cid-runtime-api', mode: 'literal' },
  },
) {
  const networks = { ...initialNetworks };
  const createCalls: Array<{ Name: string }> = [];
  let createNextThrowsStatus: number | undefined;
  const handle = {
    getNetwork(name: string) {
      const net = networks[name] ?? { inspectCalls: 0, connectCalls: [] };
      networks[name] = net;
      return {
        inspect: async () => {
          net.inspectCalls++;
          if (net.inspectImpl) return net.inspectImpl();
          if (!networks[name]?.inspectImpl) {
            const err: any = new Error('No such network'); err.statusCode = 404; throw err;
          }
        },
        connect: async (opts: { Container: string }) => {
          net.connectCalls.push(opts);
          if (net.connectImpl) return net.connectImpl(opts);
        },
      };
    },
    getContainer(name: string) {
      const r = hubResolution[name];
      return {
        inspect: async () => {
          if (!r || r.mode !== 'literal') {
            const err: any = new Error(`No such container: ${name}`); err.statusCode = 404; throw err;
          }
          return { Id: r.id, State: { Running: true } };
        },
      };
    },
    async listContainers({ filters }: any) {
      const labels: string[] = filters?.label || [];
      for (const label of labels) {
        const [, svcName] = label.split('=');
        const r = hubResolution[svcName];
        if (!r) continue;
        if (label.startsWith('coolify.resourceName=') && r.mode === 'coolify-label') return [{ Id: r.id }];
        if (label.startsWith('com.docker.compose.service=') && r.mode === 'compose-label') return [{ Id: r.id }];
      }
      return [];
    },
    async createNetwork(cfg: any) {
      createCalls.push({ Name: cfg.Name });
      if (createNextThrowsStatus !== undefined) {
        const code = createNextThrowsStatus; createNextThrowsStatus = undefined;
        const err: any = new Error('boom'); err.statusCode = code; throw err;
      }
      // After create, inspect should now succeed (network "exists").
      networks[cfg.Name] = networks[cfg.Name] ?? { inspectCalls: 0, connectCalls: [] };
      networks[cfg.Name].inspectImpl = async () => ({ Name: cfg.Name });
    },
  };
  return {
    handle,
    networks,
    createCalls,
    armCreateFailure: (status: number) => { createNextThrowsStatus = status; },
  };
}

function inject(svc: DockerContainerService, docker: any): void {
  // The class field `docker` is `readonly`; cast through unknown to mutate for the test.
  (svc as unknown as { docker: unknown }).docker = docker;
}

// ── Tests ──────────────────────────────────────────────────────────────────────────────────────

test('ensureTenantNetwork: missing workspaceId throws', async () => {
  const svc = new DockerContainerService();
  await assert.rejects(() => svc.ensureTenantNetwork(''), /workspaceId is required/);
});

test('ensureTenantNetwork: creates the bridge + connects all 3 hub services on first call', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  const name = await svc.ensureTenantNetwork('ws-1');
  assert.equal(name, 'tenant-ws-1');
  assert.equal(f.createCalls.length, 1);
  assert.equal(f.createCalls[0].Name, 'tenant-ws-1');
  const net = f.networks['tenant-ws-1'];
  // Resolver maps service names → container IDs; the connect calls carry the IDs, not the literal names.
  assert.deepEqual(net.connectCalls.map((c) => c.Container).sort(), ['cid-nats', 'cid-preview-proxy', 'cid-runtime-api']);
});

test('ensureTenantNetwork: idempotent — pre-existing bridge skips create', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker({
    'tenant-ws-2': { inspectCalls: 0, connectCalls: [], inspectImpl: async () => ({ Name: 'tenant-ws-2' }) },
  });
  inject(svc, f.handle);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await svc.ensureTenantNetwork('ws-2');
  assert.equal(f.createCalls.length, 0, 'no create when network already exists');
  // Hub services still connected (idempotent at the connect layer too).
  assert.equal(f.networks['tenant-ws-2'].connectCalls.length, 3);
});

test('ensureTenantNetwork: resolves hub services via coolify.resourceName label when no literal-name container exists (Coolify managed hosts)', async () => {
  const svc = new DockerContainerService();
  // Coolify environment: no literal-name `nats` container, but a container with label
  // coolify.resourceName=nats exists (named `<uuid>-<deploy>`).
  const f = fakeDocker({}, {
    nats: { id: 'coolify-nats-id', mode: 'coolify-label' },
    'preview-proxy': { id: 'coolify-pp-id', mode: 'coolify-label' },
    'runtime-api': { id: 'coolify-ra-id', mode: 'coolify-label' },
  });
  inject(svc, f.handle);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await svc.ensureTenantNetwork('ws-coolify');
  // Connect calls carry the actual Coolify container IDs (resolved via label), not the service names.
  assert.deepEqual(
    f.networks['tenant-ws-coolify'].connectCalls.map((c) => c.Container).sort(),
    ['coolify-nats-id', 'coolify-pp-id', 'coolify-ra-id'],
  );
});

test('ensureTenantNetwork: hub service not on this host → skip silently (Mac dev where runtime-api is a host process)', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker({}, {
    nats: { id: 'cid-nats', mode: 'literal' },
    'preview-proxy': { id: 'cid-preview-proxy', mode: 'literal' },
    'runtime-api': { id: '', mode: 'missing' }, // runtime-api is the host process; not in Docker
  });
  inject(svc, f.handle);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await svc.ensureTenantNetwork('ws-mac');
  // nats + preview-proxy connect via literal name; runtime-api skipped (not in Docker on this host).
  assert.deepEqual(
    f.networks['tenant-ws-mac'].connectCalls.map((c) => c.Container).sort(),
    ['cid-nats', 'cid-preview-proxy'],
  );
});

test('ensureTenantNetwork: 409-on-create treated as success (race with concurrent runtime-api)', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  f.armCreateFailure(409);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await assert.doesNotReject(() => svc.ensureTenantNetwork('ws-3'));
});

test('ensureTenantNetwork: any non-409 createNetwork failure propagates (fail-loud per D-TNI-9)', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  f.armCreateFailure(500);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await assert.rejects(() => svc.ensureTenantNetwork('ws-4'), /createNetwork failed/);
});

test('ensureTenantNetwork: 403 on hub-connect (already connected) is success-equivalent', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  // Wire connect for "nats" to throw 403 once.
  const origGet = f.handle.getNetwork;
  f.handle.getNetwork = (name: string) => {
    const inner = origGet.call(f.handle, name);
    return {
      ...inner,
      connect: async (opts: { Container: string }) => {
        if (opts.Container === 'nats') {
          const err: any = new Error('endpoint already exists in network'); err.statusCode = 403; throw err;
        }
        return inner.connect(opts);
      },
    };
  };
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await assert.doesNotReject(() => svc.ensureTenantNetwork('ws-5'));
});

test('ensureTenantNetwork: 404 on hub-connect (service not on this host) is success-equivalent', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  const origGet = f.handle.getNetwork;
  f.handle.getNetwork = (name: string) => {
    const inner = origGet.call(f.handle, name);
    return {
      ...inner,
      connect: async (opts: { Container: string }) => {
        if (opts.Container === 'runtime-api') {
          const err: any = new Error('No such container: runtime-api'); err.statusCode = 404; throw err;
        }
        return inner.connect(opts);
      },
    };
  };
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await assert.doesNotReject(() => svc.ensureTenantNetwork('ws-6'));
});

test('ensureTenantNetwork: concurrent calls for the same workspaceId share one promise (mutex)', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  const [a, b, c] = await Promise.all([
    svc.ensureTenantNetwork('ws-7'),
    svc.ensureTenantNetwork('ws-7'),
    svc.ensureTenantNetwork('ws-7'),
  ]);
  assert.equal(a, 'tenant-ws-7');
  assert.equal(b, 'tenant-ws-7');
  assert.equal(c, 'tenant-ws-7');
  // Exactly ONE create call despite 3 concurrent requests.
  assert.equal(f.createCalls.length, 1, 'mutex serializes concurrent provisioning');
});

test('ensureTenantNetwork: failed provision drops the lock so the next call retries (no sticky failure)', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  f.armCreateFailure(500);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';
  await assert.rejects(() => svc.ensureTenantNetwork('ws-8'));
  // Second call should retry (and now succeed since armCreateFailure was a one-shot).
  await assert.doesNotReject(() => svc.ensureTenantNetwork('ws-8'));
  assert.equal(f.createCalls.length, 2, 'second call retries create after first failed');
});

test('ensureTenantNetwork: a serial call after success RE-PROVISIONS a reaped network (no permanent memo) — INCIDENT 2026-06-02', async () => {
  // Regression: the lock map was a permanent memo (deleted only on failure), so once a network
  // was provisioned the resolved promise was cached for the life of the process. If the tenant
  // network was later reaped (orphan-session sweep frees the last sandbox → empty network removed),
  // every subsequent spawn returned the stale "it exists" promise, skipped re-creation, and the
  // container failed to start with "network tenant-… not found" → alwaysOn agents stayed dead.
  // The fix makes it a pure in-flight mutex (cleared on settle) so each serial call re-runs the
  // idempotent provisioner and re-creates a missing network.
  const svc = new DockerContainerService();
  const f = fakeDocker();
  inject(svc, f.handle);
  process.env.SHARED_HUB_SERVICES = 'nats,preview-proxy,runtime-api';

  // First spawn: network absent → created.
  await svc.ensureTenantNetwork('ws-reap');
  assert.equal(f.createCalls.length, 1, 'first call creates the network');

  // Simulate the network being reaped out from under us (inspect now 404s again).
  f.networks['tenant-ws-reap'].inspectImpl = undefined;

  // Second (serial) spawn MUST re-inspect and re-create — not inherit the stale memo.
  await svc.ensureTenantNetwork('ws-reap');
  assert.equal(f.createCalls.length, 2, 'serial call after a reap re-creates the network (pre-fix: stayed 1)');
});

test('ensureTenantNetwork: respects SHARED_HUB_SERVICES env override', async () => {
  const svc = new DockerContainerService();
  const f = fakeDocker({}, {
    nats: { id: 'cid-nats', mode: 'literal' },
    'custom-svc': { id: 'cid-custom', mode: 'literal' },
  });
  inject(svc, f.handle);
  process.env.SHARED_HUB_SERVICES = 'nats,custom-svc';
  await svc.ensureTenantNetwork('ws-9');
  assert.deepEqual(f.networks['tenant-ws-9'].connectCalls.map((c) => c.Container).sort(), ['cid-custom', 'cid-nats']);
  delete process.env.SHARED_HUB_SERVICES;
});
