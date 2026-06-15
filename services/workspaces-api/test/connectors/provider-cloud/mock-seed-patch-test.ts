#!/usr/bin/env tsx
// 🟣 MOCK-CONNECT-PARITY P5a gate — patch-mode mock seed.
//
// Day-2 simulation: a patch must merge into the LIVE world (arrays APPEND,
// other fields REPLACE) so the agent's own mutations — the reminders it sent,
// the drafts it created — SURVIVE an injected "the client replied" / "the
// invoice got paid". Replace stays the default; patching an unmaterialized
// world is a visible 409, never a silent partial world.
//
// Usage: pnpm --filter @agentworkspace/workspaces-api run test:mock-seed-patch

import crypto from 'crypto';

process.env.MOCK_PROVIDER_CLOUD = '1';
process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 7).toString('base64');

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

function makeRes() {
  const res: any = { statusCode: 0, body: undefined };
  res.status = (s: number) => { res.statusCode = s; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}

async function main() {
  const { seedWorld, getWorld, patchWorld, clearWorlds } =
    await import('../../../src/modules/connectors/provider-cloud/state');
  const { ConnectorsController } = await import('../../../src/modules/connectors/ConnectorsController');

  const WS = crypto.randomUUID();

  // ── CASE 1 — state semantics: arrays append, scalars replace ───────────────
  console.log('\nCASE 1 — patchWorld merge semantics');
  {
    clearWorlds();
    seedWorld(WS, 'stripe', { invoices: [{ id: 'in_1', status: 'open' }], seq: 1, note: 'day-1' });
    const r = patchWorld(WS, 'stripe', { invoices: [{ id: 'in_2', status: 'paid' }], seq: 9 });
    check('patch on a live world → patched', r === 'patched', r);
    const w = getWorld<any>(WS, 'stripe', () => ({ invoices: [] }));
    check('arrays APPEND (agent mutations survive)', w.invoices.length === 2 && w.invoices[0].id === 'in_1' && w.invoices[1].id === 'in_2',
      JSON.stringify(w.invoices));
    check('scalars REPLACE', w.seq === 9, w.seq);
    check('untouched fields survive', w.note === 'day-1', w.note);

    const absent = patchWorld(WS, 'quickbooks', { invoices: [] });
    check('patch on an unmaterialized world → absent', absent === 'absent', absent);
  }

  // ── CASE 2 — controller route semantics ─────────────────────────────────────
  console.log('\nCASE 2 — mockSeed mode=replace|patch + 409 + gated-off');
  {
    clearWorlds();
    const controller = new ConnectorsController({} as any, {} as any, {} as any);
    const req = (body: Record<string, unknown>) => ({ params: {}, body, ctx: { workspaceId: WS }, path: '/t' }) as any;

    let res = makeRes();
    await controller.mockSeed(req({ kind: 'stripe', world: { invoices: [{ id: 'in_1' }] } }), res);
    check('seed (default replace) → 200', res.statusCode === 200, `${res.statusCode}: ${JSON.stringify(res.body).slice(0, 200)}`);

    res = makeRes();
    await controller.mockSeed(req({ kind: 'stripe', world: { invoices: [{ id: 'in_2' }] }, mode: 'patch' }), res);
    check('patch → 200', res.statusCode === 200, res.statusCode);
    const w = getWorld<any>(WS, 'stripe', () => ({ invoices: [] }));
    check('controller patch appended', w.invoices.length === 2, JSON.stringify(w.invoices));

    res = makeRes();
    await controller.mockSeed(req({ kind: 'quickbooks', world: { x: 1 }, mode: 'patch' }), res);
    check('patch on unmaterialized world → 409 world-not-materialized', res.statusCode === 409,
      `${res.statusCode}: ${JSON.stringify(res.body).slice(0, 200)}`);

    delete process.env.MOCK_PROVIDER_CLOUD;
    res = makeRes();
    await controller.mockSeed(req({ kind: 'stripe', world: {} }), res);
    check('flag off → 404', res.statusCode === 404, res.statusCode);
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
