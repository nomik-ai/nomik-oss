#!/usr/bin/env tsx
// Unit coverage for WorkspaceNetworkEraser — the GDPR plane-4 step from
// `docs/specs/TENANT-NETWORK-ISOLATION.md` D-TNI-10. Exercises idempotency
// (missing-net = no-op success, already-disconnected = continue) and the
// fail-loud surface for unexpected errors.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkspaceNetworkEraser,
  type NetworkProvider,
  type NetworkHandle,
} from '../src/infrastructure/erase/WorkspaceNetworkEraser';

type FakeNet = {
  inspectImpl?: () => Promise<unknown>;
  disconnectImpl?: (opts: { Container: string; Force?: boolean }) => Promise<unknown>;
  removeImpl?: () => Promise<unknown>;
  disconnectedContainers: string[];
  removed: boolean;
};

function fakeProvider(networks: Record<string, FakeNet> = {}): { provider: NetworkProvider; nets: Record<string, FakeNet> } {
  const nets = networks;
  const provider: NetworkProvider = {
    getNetwork(name: string): NetworkHandle {
      if (!nets[name]) nets[name] = { disconnectedContainers: [], removed: false };
      const n = nets[name];
      return {
        async inspect() {
          if (n.inspectImpl) return n.inspectImpl();
          const err: any = new Error('No such network'); err.statusCode = 404; throw err;
        },
        async disconnect(opts) {
          if (n.disconnectImpl) return n.disconnectImpl(opts);
          n.disconnectedContainers.push(opts.Container);
        },
        async remove() {
          if (n.removeImpl) return n.removeImpl();
          n.removed = true;
        },
      };
    },
  };
  return { provider, nets };
}

test('erase: missing network returns removed=false + skippedReason (no-op success)', async () => {
  const { provider } = fakeProvider();
  const eraser = new WorkspaceNetworkEraser(provider, ['nats', 'preview-proxy', 'runtime-api']);
  const r = await eraser.erase('ws-missing');
  assert.equal(r.removed, false);
  assert.equal(r.network, 'tenant-ws-missing');
  assert.match(r.skippedReason ?? '', /did not exist/);
  assert.deepEqual(r.disconnected, []);
});

test('erase: existing network disconnects all hub services + removes', async () => {
  const { provider, nets } = fakeProvider({
    'tenant-ws-1': {
      inspectImpl: async () => ({ Name: 'tenant-ws-1' }),
      disconnectedContainers: [],
      removed: false,
    },
  });
  const eraser = new WorkspaceNetworkEraser(provider, ['nats', 'preview-proxy', 'runtime-api']);
  const r = await eraser.erase('ws-1');
  assert.equal(r.removed, true);
  assert.equal(r.network, 'tenant-ws-1');
  assert.deepEqual(r.disconnected.sort(), ['nats', 'preview-proxy', 'runtime-api']);
  assert.equal(nets['tenant-ws-1'].removed, true);
});

test('erase: 403 / "not connected" on disconnect is idempotent success', async () => {
  const { provider } = fakeProvider({
    'tenant-ws-2': {
      inspectImpl: async () => ({ Name: 'tenant-ws-2' }),
      disconnectImpl: async (opts) => {
        if (opts.Container === 'nats') {
          const err: any = new Error('nats is not connected to network tenant-ws-2'); err.statusCode = 403; throw err;
        }
      },
      disconnectedContainers: [],
      removed: false,
    },
  });
  const eraser = new WorkspaceNetworkEraser(provider, ['nats', 'preview-proxy', 'runtime-api']);
  const r = await eraser.erase('ws-2');
  assert.equal(r.removed, true);
  // nats wasn't disconnected (was already off); preview-proxy + runtime-api succeed.
  assert.deepEqual(r.disconnected.sort(), ['preview-proxy', 'runtime-api']);
});

test('erase: 404 on disconnect (service not containerized) is idempotent success', async () => {
  const { provider } = fakeProvider({
    'tenant-ws-3': {
      inspectImpl: async () => ({ Name: 'tenant-ws-3' }),
      disconnectImpl: async (opts) => {
        if (opts.Container === 'runtime-api') {
          const err: any = new Error('No such container: runtime-api'); err.statusCode = 404; throw err;
        }
      },
      disconnectedContainers: [],
      removed: false,
    },
  });
  const eraser = new WorkspaceNetworkEraser(provider, ['nats', 'preview-proxy', 'runtime-api']);
  const r = await eraser.erase('ws-3');
  assert.equal(r.removed, true);
  assert.deepEqual(r.disconnected.sort(), ['nats', 'preview-proxy']);
});

test('erase: unexpected disconnect error propagates (fail-loud)', async () => {
  const { provider } = fakeProvider({
    'tenant-ws-4': {
      inspectImpl: async () => ({ Name: 'tenant-ws-4' }),
      disconnectImpl: async () => {
        const err: any = new Error('docker daemon down'); err.statusCode = 500; throw err;
      },
      disconnectedContainers: [],
      removed: false,
    },
  });
  const eraser = new WorkspaceNetworkEraser(provider, ['nats']);
  await assert.rejects(() => eraser.erase('ws-4'), /disconnect.*failed.*docker daemon down/);
});

test('erase: remove failure propagates (e.g. orphan endpoint still attached)', async () => {
  const { provider } = fakeProvider({
    'tenant-ws-5': {
      inspectImpl: async () => ({ Name: 'tenant-ws-5' }),
      removeImpl: async () => {
        const err: any = new Error('has active endpoints'); err.statusCode = 403; throw err;
      },
      disconnectedContainers: [],
      removed: false,
    },
  });
  const eraser = new WorkspaceNetworkEraser(provider, ['nats']);
  await assert.rejects(() => eraser.erase('ws-5'), /remove.*failed.*active endpoints/);
});
