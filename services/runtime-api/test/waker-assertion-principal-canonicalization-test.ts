#!/usr/bin/env tsx
// Regression — WakerAssertionMinter canonicalizes the waker id (auth.users.id, as the messaging
// layer addresses humans) → identity.principals.id (what connector_binding.bound_principal_id stores
// and ConnectionResolver matches against).
//
// THE BUG THIS PINS: the minter stamped the incoming id into the assertion's `actingPrincipalId` claim
// VERBATIM. But server.ts recordHuman + the DM `from`/channel sender are auth.users.id, while bindings
// are keyed by identity.principals.id. So the assertion carried a user id, ConnectionResolver compared
// it to bound_principal_id, never matched → EVERY human waker's personal connectors were unreachable
// (the agent saw `[binding-not-found] no connection available`, even with Gmail showing "active").
//
// No NATS, no real DB. A fake db answers the two SECURITY DEFINER lookups; a generated RS256 key signs
// the token; we decode (not verify) the claims. Two cases:
//   1. waker id IS a user id (lookup hits) → claim is the resolved principal id (the fix).
//   2. waker id is ALREADY a principal id (lookup misses — the S2S approval-resolution wake) → verbatim.
//
// Run: pnpm --filter @agentworkspace/runtime-api exec tsx test/waker-assertion-principal-canonicalization-test.ts

import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// S2S signing key MUST be set before the minter's mintServiceToken → loadPrivateKey runs.
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.SERVICE_S2S_PRIVATE_KEY = privateKey;

// Loaded inside main() (dynamic import) so the env above is set first — avoids top-level await
// (unsupported under tsx's cjs transform).
let WakerAssertionMinter: any;

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

// Mirror the live data: the human's DM/runtime id is auth.users.id; the binding is keyed by the
// principal id the SECURITY DEFINER lookup returns for that user.
const USER_ID = 'f1adbc21-93dd-428c-b0db-8b26f9ba11d4';      // auth.users.id (what messaging passes)
const PRINCIPAL_ID = 'f3d039ee-20ca-43dc-8324-3723d2abe9a2'; // identity.principals.id (bound_principal_id)
const AGENT_ID = 'agent-1';
const AGENT_PRINCIPAL = 'agent-principal-xyz';
const WS = 'ws-1';

// A waker id that is ALREADY a principal id (no auth.users row maps to it) — the S2S approval path.
const PRINCIPAL_DIRECT = '00000000-0000-4000-8000-000000000abc';

function makeDb(): any {
  return {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('get_agent_principal_by_agent_id')) {
        return { rows: [{ principal_id: AGENT_PRINCIPAL }] };
      }
      if (sql.includes('get_human_principal_by_user_id')) {
        // Hit only for the real user id; a principal id passed here resolves to null (no such user).
        return { rows: [{ id: params[0] === USER_ID ? PRINCIPAL_ID : null }] };
      }
      return { rows: [] };
    },
  };
}

function claimOf(token: string | undefined): Record<string, unknown> {
  if (!token) return {};
  return (jwt.decode(token) as Record<string, unknown>) ?? {};
}

async function main() {
  ({ WakerAssertionMinter } = await import('../src/infrastructure/auth/WakerAssertionMinter'));

  // ── CASE 1 — waker id is a user id → claim is the canonical principal id ──
  console.log('\nCASE 1 — user id waker → assertion claim is the identity.principals.id');
  {
    const minter = new WakerAssertionMinter(makeDb());
    const token = await minter.mint(USER_ID, AGENT_ID, WS);
    const claims = claimOf(token);
    check('assertion minted', typeof token === 'string' && !!token);
    check('actingPrincipalId = resolved principal id (NOT the user id)',
      claims.actingPrincipalId === PRINCIPAL_ID,
      `got ${String(claims.actingPrincipalId)}`);
    check('actingPrincipalId is NOT the raw user id', claims.actingPrincipalId !== USER_ID);
    check('agentPrincipalId carried through', claims.agentPrincipalId === AGENT_PRINCIPAL);
    check('workspaceId carried through', claims.workspaceId === WS);
  }

  // ── CASE 2 — waker id already a principal id (S2S approval wake) → verbatim ──
  console.log('\nCASE 2 — already-principal waker id (lookup miss) → used verbatim');
  {
    const minter = new WakerAssertionMinter(makeDb());
    const token = await minter.mint(PRINCIPAL_DIRECT, AGENT_ID, WS);
    const claims = claimOf(token);
    check('actingPrincipalId used verbatim when not a user id',
      claims.actingPrincipalId === PRINCIPAL_DIRECT,
      `got ${String(claims.actingPrincipalId)}`);
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
