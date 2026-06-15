#!/usr/bin/env tsx
// 🟣 MOCK-CONNECT-PARITY P4 gate — paste-path credential substitution.
//
// In a MOCK_PROVIDER_CLOUD env, createConnection must replace the user-pasted
// api_key credential with the kind's ~ws~-marked mock credential BEFORE the D57
// validate-on-write probe and the vault write — a verbatim paste has no tenancy
// marker, so every later simulator call would fall to the shared __default__
// world (cross-workspace bleed). With the flag off, the paste flows verbatim.
//
// Kind under test: qonto (marketplace api_key family, validator probes the
// registered simulator). Fake db/repo/publisher; the validator's live test-call
// is the REAL fetch → interceptor → qonto simulator.
//
// Usage: pnpm --filter @agentworkspace/workspaces-api run test:mock-connect-paste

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
  const { installProviderCloud } = await import('../../../src/modules/connectors/provider-cloud/install');
  const { ConnectorsController } = await import('../../../src/modules/connectors/ConnectorsController');
  const { decryptSecret } = await import('@nomik/platform');

  installProviderCloud();

  const WS = crypto.randomUUID();
  const PRINCIPAL = crypto.randomUUID();

  function drive() {
    const queries: { sql: string; params: unknown[] }[] = [];
    const published: unknown[] = [];
    const db = { query: async (sql: string, params: unknown[]) => { queries.push({ sql, params }); return { rows: [] }; } };
    const repo = {
      insert: async (row: any) => ({ id: crypto.randomUUID(), ...row }),
    };
    const publisher = { publish: async (e: unknown) => { published.push(e); } };
    const controller = new ConnectorsController(db as any, repo as any, {} as any, undefined, publisher as any);
    const req = {
      params: { kind: 'qonto' },
      body: { authMode: 'api_key', payload: { login: 'garbage-login', secretKey: 'garbage-secret' } },
      principal: { id: PRINCIPAL, type: 'human' },
      ctx: { workspaceId: WS },
      path: '/t', protocol: 'http', get: (_h: string) => 'localhost:3103',
    } as any;
    return { controller, req, queries, published };
  }

  const vaultBlob = (queries: { sql: string; params: unknown[] }[]) => {
    const vi = queries.find((q) => q.sql.includes('INSERT INTO workspace.vault_secrets'));
    if (!vi) return null;
    const [vws, , ciphertext] = vi.params as [string, string, string];
    return JSON.parse(decryptSecret(ciphertext, vws)) as Record<string, unknown>;
  };

  // ── CASE 1 — flag on: pasted garbage is substituted, validated, vaulted marked ──
  console.log('\nCASE 1 — MOCK_PROVIDER_CLOUD on: substitution before validation + vault');
  {
    const { controller, req, queries, published } = drive();
    const res = makeRes();
    await controller.createConnection(req, res);
    check('createConnection 201 (validator passed against the simulator)', res.statusCode === 201,
      `${res.statusCode}: ${JSON.stringify(res.body).slice(0, 300)}`);
    const blob = vaultBlob(queries);
    check('vault write happened', !!blob);
    if (blob) {
      check('vaulted secretKey is the ~ws~-marked mock credential',
        typeof blob.secretKey === 'string' && (blob.secretKey as string).includes(`~ws~${WS}~qonto`), blob.secretKey);
      check('vaulted login is the northwind mock identity (not the garbage paste)',
        blob.login === 'northwind-trading-1234', blob.login);
    }
    check('activation event published', published.length === 1, published.length);
  }

  // ── CASE 2 — flag off: the paste flows VERBATIM (no silent substitution) ────
  console.log('\nCASE 2 — MOCK_PROVIDER_CLOUD off: no substitution');
  {
    delete process.env.MOCK_PROVIDER_CLOUD;
    const { controller, req, queries } = drive();
    const res = makeRes();
    await controller.createConnection(req, res);
    const blob = vaultBlob(queries);
    if (blob) {
      // Validator happened to accept (the in-process simulator is still
      // registered and auth-gates on header presence) — then the vaulted
      // credential MUST be the verbatim paste.
      check('vaulted secretKey is the verbatim paste', blob.secretKey === 'garbage-secret', blob.secretKey);
    } else {
      // Or the validator rejected the garbage — D57 fail-closed, no DB writes.
      check('validator rejected garbage → 412/4xx, no vault write', res.statusCode >= 400, res.statusCode);
    }
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
