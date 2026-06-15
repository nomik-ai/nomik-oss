#!/usr/bin/env tsx
// INVOICING — the server-side finance entitlement FENCE (requireModuleEntitlement). The FE FeatureGate
// only hides the surface; this proves the route guard ENFORCES the plan gate, so a direct API call or an
// agent's invoice_* MCP tool can't bypass it. Pure unit — stubbed EntitlementService/FeatureFlagReader,
// no DB. Runs under default edition (cloud), where finance (cloudOnly) resolves normally.
//   pnpm exec tsx test/invoicing-entitlement-gate-test.ts

import winston from 'winston';
import { requireModuleEntitlement } from '../src/modules/suite/requireModuleEntitlement';
import type { EntitlementService } from '../src/application/services/EntitlementService';
import type { FeatureFlagReader } from '../src/modules/suite/FeatureFlagReader';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra?: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? '  — ' + extra : '')); } };
const log = winston.createLogger({ silent: true });

// A stub EntitlementService that returns a fixed `finance` feature flag.
const entSvc = (finance: boolean): EntitlementService => ({
  getEntitlements: async () => ({ source: 'stripe', planId: 'free', status: 'active', entitlements: { features: { finance } } }),
} as unknown as EntitlementService);
const flagReader = (flags: Record<string, boolean> = {}): FeatureFlagReader => ({
  getFlags: async () => flags,
} as unknown as FeatureFlagReader);

// Minimal Express req/res/next doubles that capture the outcome.
function harness(workspaceId: string | undefined) {
  const out: { status?: number; nexted?: boolean } = {};
  const req: any = { ctx: workspaceId ? { workspaceId } : undefined, path: '/v1/workspaces/x/invoices' };
  const res: any = { status(c: number) { out.status = c; return this; }, json() { return this; } };
  const next = () => { out.nexted = true; };
  return { req, res, next, out };
}

async function main() {
  delete process.env.EDITION; // default → cloud (finance is cloudOnly; only stripped under oss)

  // 1. entitled (finance:true, no flag override) → passes through
  {
    const gate = requireModuleEntitlement(entSvc(true), flagReader(), 'finance', log);
    const { req, res, next, out } = harness('ws-1');
    await gate(req, res, next);
    ok(out.nexted === true && out.status === undefined, 'finance entitled → next() (no 4xx)', `status=${out.status} nexted=${out.nexted}`);
  }

  // 2. NOT entitled (finance:false) → 403, blocked
  {
    const gate = requireModuleEntitlement(entSvc(false), flagReader(), 'finance', log);
    const { req, res, next, out } = harness('ws-1');
    await gate(req, res, next);
    ok(out.status === 403 && !out.nexted, 'finance NOT entitled → 403 (blocked)', `status=${out.status} nexted=${out.nexted}`);
  }

  // 3. entitled BUT killed by a per-workspace flag override → 'soon' → 403
  {
    const gate = requireModuleEntitlement(entSvc(true), flagReader({ finance: false }), 'finance', log);
    const { req, res, next, out } = harness('ws-1');
    await gate(req, res, next);
    ok(out.status === 403 && !out.nexted, 'flag override OFF beats entitlement → 403', `status=${out.status}`);
  }

  // 4. no workspace on the request → 401
  {
    const gate = requireModuleEntitlement(entSvc(true), flagReader(), 'finance', log);
    const { req, res, next, out } = harness(undefined);
    await gate(req, res, next);
    ok(out.status === 401 && !out.nexted, 'no workspace context → 401', `status=${out.status}`);
  }

  // 5. OSS edition strips finance (cloudOnly) → 403 even when entitled
  {
    process.env.EDITION = 'oss';
    const gate = requireModuleEntitlement(entSvc(true), flagReader(), 'finance', log);
    const { req, res, next, out } = harness('ws-1');
    await gate(req, res, next);
    ok(out.status === 403 && !out.nexted, 'OSS edition strips finance (cloudOnly) → 403', `status=${out.status}`);
    delete process.env.EDITION;
  }

  // 6. unknown module id is a wiring bug → throws at construction, not a request error
  {
    let threw = false;
    try { requireModuleEntitlement(entSvc(true), flagReader(), 'nope-not-a-module', log); } catch { threw = true; }
    ok(threw, 'unknown module id throws at wire time');
  }

  console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing entitlement-gate DoD — ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
