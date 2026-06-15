// 🟣 PROVIDER-CLOUD — Zapier catch-hook simulator verification.
//
// Gate: the REAL zapier adapter (adapters/zapier/actions.ts) builds the request
// and PARSES the response. send_to_zap raw-fetch-POSTs to a hooks.zapier.com
// catch-hook URL and reads r.ok + r.text(); a wrong-shaped reply makes it throw
// or report failure. We assert the real adapter returns a production-shaped
// result, the write lands in the mutable world, and a follow-up send reads it
// back. list_destinations is purely local (no wire) and exercised too.

import test from 'node:test';
import assert from 'node:assert/strict';

import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken, getWorld } from '../../../src/modules/connectors/provider-cloud/state';
import { zapierSimulator, initZapierWorld, type ZapierWorld } from '../../../src/modules/connectors/provider-cloud/simulators/zapier';
import { sendToZapAction, listDestinationsAction } from '../../../src/modules/connectors/adapters/zapier/actions';

const ORIGIN = 'https://hooks.zapier.com';

// The hookId segment carries the workspace tenancy marker via mockToken, plus a
// human label suffix ("finance") so the seeded inbox is addressable. The mock
// provisioner builds destination URLs exactly this way.
function hookUrl(label: string): string {
  // mockToken('', 'ws1', 'zapier') → "~ws~ws1~zapier"; append the label.
  // `~` is an unreserved URL path char — keep it raw so the tenancy marker
  // survives URL normalization on the wire (req.path is the decoded pathname).
  const hookId = `${mockToken('', 'ws1', 'zapier')}-${label}`;
  return `${ORIGIN}/hooks/catch/2024601/${hookId}/`;
}

function makeCtx() {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    credential: {
      destinations: [
        { id: 'finance-feed', label: 'Finance feed', url: hookUrl('finance') },
        { id: 'ops-feed', label: 'Ops feed', url: hookUrl('ops') },
      ],
      signing_secret: 'whsec_test',
    },
  };
}

test('zapier: send_to_zap POSTs to the catch-hook and parses the real envelope', async () => {
  installInterceptor();
  registerSimulator(ORIGIN, zapierSimulator);
  try {
    const ctx = makeCtx();

    const res = await sendToZapAction.handler(
      { destination: 'finance-feed', payload: { event: 'invoice.paid', invoice_number: 'INV-2099', amount: 1234.5 } },
      ctx as never,
    );

    // Real adapter result shape: { status, success, destination_label, response_body }.
    const data = res.data as { status: number; success: boolean; destination_label: string | null; response_body: string | null };
    assert.equal(data.status, 200, 'catch-hook answers HTTP 200');
    assert.equal(data.success, true, 'r.ok true → success');
    assert.equal(data.destination_label, 'Finance feed', 'echoes the destination label');

    // The body must be the real Zapier catch-hook acceptance envelope.
    const body = JSON.parse(data.response_body ?? '{}');
    assert.equal(body.status, 'success', 'catch-hook { status: "success" }');
    assert.ok(typeof body.id === 'string' && body.id.length > 0, 'has a catch id');
    assert.ok(typeof body.request_id === 'string', 'has a request_id');
    assert.ok(typeof body.attempt === 'string', 'has an attempt id');

    // Adapter attaches a widget — confirm it built without throwing.
    assert.ok(res.widget, 'widget present');
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('zapier: write mutates the world + universe-coherent seed + read-back', async () => {
  installInterceptor();
  registerSimulator(ORIGIN, zapierSimulator);
  try {
    const ctx = makeCtx();

    // World for ws1 is seeded with the universe "finance" inbox (paid invoices).
    const seeded = getWorld('ws1', 'zapier', initZapierWorld) as ZapierWorld;
    const before = seeded.inbox.finance?.length ?? 0;
    assert.ok(before >= 1, 'finance inbox is seeded from the universe');
    // Coherence: the seed references the shared business universe (INV-200x).
    const seedNumbers = (seeded.inbox.finance ?? []).map((c) => c.payload.invoice_number);
    assert.ok(seedNumbers.some((n) => typeof n === 'string' && (n as string).startsWith('INV-200')), 'seed cites universe invoices');

    // Two writes to the same hook — the world must grow and ids must differ.
    const r1 = await sendToZapAction.handler(
      { destination: 'finance-feed', payload: { event: 'invoice.paid', invoice_number: 'INV-3001' } },
      ctx as never,
    );
    const r2 = await sendToZapAction.handler(
      { destination: 'finance-feed', payload: { event: 'invoice.paid', invoice_number: 'INV-3002' } },
      ctx as never,
    );
    const id1 = JSON.parse((r1.data as { response_body: string }).response_body).id;
    const id2 = JSON.parse((r2.data as { response_body: string }).response_body).id;
    assert.notEqual(id1, id2, 'each catch gets a distinct id');

    // Read-back: the mutable world reflects both writes appended to the seed.
    const after = getWorld('ws1', 'zapier', initZapierWorld) as ZapierWorld;
    assert.equal(after.inbox.finance.length, before + 2, 'world inbox grew by 2');
    const captured = after.inbox.finance.slice(-2).map((c) => c.payload.invoice_number);
    assert.deepEqual(captured, ['INV-3001', 'INV-3002'], 'exact payloads landed in order');
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('zapier: direct URL (no registered destination) still works', async () => {
  installInterceptor();
  registerSimulator(ORIGIN, zapierSimulator);
  try {
    const ctx = makeCtx();
    const res = await sendToZapAction.handler(
      { destination: hookUrl('adhoc'), payload: { ping: true } },
      ctx as never,
    );
    const data = res.data as { status: number; success: boolean; destination_label: string | null };
    assert.equal(data.status, 200);
    assert.equal(data.success, true);
    assert.equal(data.destination_label, null, 'direct URL has no label');
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('zapier: list_destinations is local and masks URLs (no wire)', async () => {
  installInterceptor();
  registerSimulator(ORIGIN, zapierSimulator);
  try {
    const ctx = makeCtx();
    const res = await listDestinationsAction.handler({}, ctx as never);
    const data = res.data as { count: number; destinations: Array<{ id: string; label: string; url_preview: string }> };
    assert.equal(data.count, 2);
    assert.equal(data.destinations[0].label, 'Finance feed');
    // The full secret URL is never exposed — only host + tail.
    assert.ok(data.destinations[0].url_preview.startsWith('hooks.zapier.com'), 'masked to host + tail');
    assert.ok(!data.destinations[0].url_preview.includes('ws~ws1'), 'tenancy marker not leaked');
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});
