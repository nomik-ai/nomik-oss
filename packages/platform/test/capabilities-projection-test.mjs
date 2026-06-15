#!/usr/bin/env node
// WS7 §3 — GET /v1/capabilities HTTP projection acceptance.
//
// test:capability-registry pins the registry SHAPE (zod + projection
// helpers). This test pins the HTTP surface: the registry is actually
// reachable to UI / Nomik MCP / agent MCP consumers. If anyone accidentally
// drops the route, this test catches it.
//
// Reuses the workspaces-api boot from the existing http-cross-tenant +
// last-owner-http + vault-secret-quota tests (same RSA keypair pattern; no
// new infra).

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import {
  PRIMITIVES,
  listPrimitivesForSurface
} from '../dist/capabilities/index.js';

const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://postgres:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair workspaces-api was booted with)');
  process.exit(2);
}

const EMAIL = `caps-${process.pid}@test.local`;

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: user.email, isEmailVerified: true, isActive: true, sessionId: user.id },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

async function http(method, path, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${WORKSPACES}${path}`, { method, headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Seed a user (no workspace needed — /v1/capabilities is workspace-less).
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);
  const user = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Caps','x') RETURNING id`,
    [EMAIL]
  )).rows[0];
  user.email = EMAIL;

  const token = mintToken(user);

  // ── Anon → 401 ──────────────────────────────────────────────────────────
  console.log('── auth gate ────────────────────────────────────────────────────');
  const anon = await http('GET', '/v1/capabilities', null);
  check(`anon GET /v1/capabilities → 401 (got ${anon.status})`, anon.status === 401);

  // ── Authed → 200 + correct projection shape ────────────────────────────
  console.log('\n── projection shape ────────────────────────────────────────────');
  const r = await http('GET', '/v1/capabilities', token);
  check(`authed GET /v1/capabilities → 200 (got ${r.status})`, r.status === 200);

  const data = r.body?.data;
  check('response has .primitives array', Array.isArray(data?.primitives));
  // ORACLE-UNIFICATION: the third surface/actor is 'specialist' (was 'agent').
  check('response has .surfaces.{ui,oracle,specialist}',
    data?.surfaces && Array.isArray(data.surfaces.ui) && Array.isArray(data.surfaces.oracle) && Array.isArray(data.surfaces.specialist));
  check('response has .actors.{human,oracle,specialist}',
    data?.actors && Array.isArray(data.actors.human) && Array.isArray(data.actors.oracle) && Array.isArray(data.actors.specialist));

  // ── Projection MATCHES local registry (no drift in serialization) ──────
  console.log('\n── projection identity ─────────────────────────────────────────');
  const ids = new Set(data.primitives.map((p) => p.id));
  const localIds = new Set(Object.keys(PRIMITIVES));
  const missingOnWire = [...localIds].filter((id) => !ids.has(id));
  const extraOnWire = [...ids].filter((id) => !localIds.has(id));
  check(`HTTP primitives match local PRIMITIVES (missing: ${missingOnWire.length || 'none'}; extra: ${extraOnWire.length || 'none'})`,
    missingOnWire.length === 0 && extraOnWire.length === 0,
    JSON.stringify({ missingOnWire: missingOnWire.slice(0, 3), extraOnWire: extraOnWire.slice(0, 3) }));

  const uiLocal = new Set(listPrimitivesForSurface('ui'));
  const uiWire = new Set(data.surfaces.ui);
  check(`UI surface matches local projection (got ${uiWire.size}, expected ${uiLocal.size})`,
    uiLocal.size === uiWire.size && [...uiLocal].every((id) => uiWire.has(id)));

  const oracleLocal = new Set(listPrimitivesForSurface('oracle'));
  const oracleWire = new Set(data.surfaces.oracle);
  check(`Nomik surface matches local projection (got ${oracleWire.size}, expected ${oracleLocal.size})`,
    oracleLocal.size === oracleWire.size && [...oracleLocal].every((id) => oracleWire.has(id)));

  // ── Per-primitive shape sanity ──────────────────────────────────────────
  console.log('\n── per-primitive shape ────────────────────────────────────────');
  const sample = data.primitives.find((p) => p.id === 'agent.create');
  check(`'agent.create' on wire has id`, sample?.id === 'agent.create');
  check(`'agent.create' on wire has gateClass='approval'`, sample?.gateClass === 'approval');

  const oracleOnly = data.primitives.find((p) => p.id === 'member_context.update_model');
  check(`'member_context.update_model' on wire has actors=['oracle']`,
    Array.isArray(oracleOnly?.actors) && oracleOnly.actors.length === 1 && oracleOnly.actors[0] === 'oracle');

  // ── Teardown ────────────────────────────────────────────────────────────
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [user.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ capabilities projection FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log(`\n✅ capabilities projection holds: ${data.primitives.length} primitives on wire match local registry`);
}

main().catch((e) => {
  console.error('capabilities-projection-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
