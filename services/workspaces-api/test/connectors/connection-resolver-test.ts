#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING §15 — test:connector-acting-principal-resolution +
// test:connector-principal-isolation (the pure-logic half). Proves the single
// scope rule (ConnectionResolver, §7.0): precedence my-personal > workspace > deny;
// a personal binding is NEVER selected for a different (or NULL) acting principal.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-acting-principal-resolution

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionResolver, type ResolvedBinding, type ResolverDb } from '../../src/modules/connectors/ConnectionResolver';

const ALICE = 'aaaaaaaa-0000-0000-0000-000000000001';
const BOB = 'bbbbbbbb-0000-0000-0000-000000000002';
const WS = 'wssssss0-0000-0000-0000-000000000000';

function binding(over: Partial<ResolvedBinding>): ResolvedBinding {
  return {
    id: 'id-' + Math.abs(JSON.stringify(over).length), // deterministic-ish, no Date/random
    workspace_id: WS,
    kind: 'google_workspace',
    status: 'active',
    auth_mode: 'oauth',
    credentials_vault_ref: 'gws:key',
    bound_principal_id: null,
    label: null,
    is_default_for_principal: false,
    ...over,
  };
}

/** Fake db that returns canned rows regardless of SQL. */
function fakeDb(rows: ResolvedBinding[]): ResolverDb {
  return { query: async <T>() => ({ rows: rows as unknown as T[] }) };
}

// ── checkScope (explicit-bindingId path) ──────────────────────────────────────

test('checkScope: workspace binding is usable by anyone (incl. NULL acting)', () => {
  const ws = binding({ bound_principal_id: null });
  assert.equal(ConnectionResolver.checkScope(ws, null).ok, true);
  assert.equal(ConnectionResolver.checkScope(ws, ALICE).ok, true);
});

test('checkScope: personal binding usable ONLY by its owner', () => {
  const aliceBinding = binding({ id: 'b-alice', bound_principal_id: ALICE });
  assert.equal(ConnectionResolver.checkScope(aliceBinding, ALICE).ok, true);

  const asBob = ConnectionResolver.checkScope(aliceBinding, BOB);
  assert.equal(asBob.ok, false);
  assert.equal(asBob.ok === false && asBob.code, 'principal_binding_mismatch');

  // NULL acting (autonomous) can NEVER use a personal binding — fail-closed.
  const asNull = ConnectionResolver.checkScope(aliceBinding, null);
  assert.equal(asNull.ok, false);
  assert.equal(asNull.ok === false && asNull.code, 'principal_binding_mismatch');
});

test('checkScope: inactive binding is rejected', () => {
  const r = ConnectionResolver.checkScope(binding({ status: 'revoked' }), ALICE);
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, 'connection_not_active');
});

// ── select (by-kind precedence) ───────────────────────────────────────────────

test('select: my-personal beats workspace-shared', () => {
  const rows = [binding({ id: 'shared', bound_principal_id: null }), binding({ id: 'mine', bound_principal_id: ALICE })];
  const r = ConnectionResolver.select(rows, ALICE);
  assert.equal(r.ok, true);
  assert.equal(r.ok === true && r.binding.id, 'mine');
});

test('select: NULL acting (autonomous) gets workspace-shared only, never personal', () => {
  const rows = [binding({ id: 'mine', bound_principal_id: ALICE }), binding({ id: 'shared', bound_principal_id: null })];
  const r = ConnectionResolver.select(rows, null);
  assert.equal(r.ok, true);
  assert.equal(r.ok === true && r.binding.id, 'shared');
});

test('select: only-another-member personal ⇒ mismatch (no silent fallback)', () => {
  const rows = [binding({ id: 'bob', bound_principal_id: BOB })];
  const r = ConnectionResolver.select(rows, ALICE);
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, 'principal_binding_mismatch');
});

test('select: NULL acting + only personal bindings ⇒ no workspace ⇒ mismatch', () => {
  const rows = [binding({ id: 'alice', bound_principal_id: ALICE })];
  const r = ConnectionResolver.select(rows, null);
  assert.equal(r.ok, false);
});

test('select: nothing active ⇒ binding_required', () => {
  const r = ConnectionResolver.select([], ALICE);
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, 'binding_required');
});

test('select: multi-account, none default ⇒ connection_ambiguous with labels', () => {
  const rows = [
    binding({ id: 'work', bound_principal_id: ALICE, label: 'work' }),
    binding({ id: 'perso', bound_principal_id: ALICE, label: 'perso' }),
  ];
  const r = ConnectionResolver.select(rows, ALICE);
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, 'connection_ambiguous');
  assert.deepEqual(r.ok === false ? r.labels?.sort() : [], ['perso', 'work']);
});

test('select: multi-account with a default ⇒ default chosen', () => {
  const rows = [
    binding({ id: 'work', bound_principal_id: ALICE, label: 'work', is_default_for_principal: true }),
    binding({ id: 'perso', bound_principal_id: ALICE, label: 'perso' }),
  ];
  const r = ConnectionResolver.select(rows, ALICE);
  assert.equal(r.ok, true);
  assert.equal(r.ok === true && r.binding.id, 'work');
});

// ── resolveByBindingId / resolveByKind (with a fake db) ───────────────────────

test('resolveByBindingId: cross-tenant id is invisible ⇒ binding_required', async () => {
  const resolver = new ConnectionResolver(fakeDb([binding({ workspace_id: 'other-ws', bound_principal_id: null })]));
  const r = await resolver.resolveByBindingId(WS, 'b-x', ALICE);
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, 'binding_required');
});

test('resolveByKind: autonomous (null) picks the workspace binding', async () => {
  const resolver = new ConnectionResolver(fakeDb([
    binding({ id: 'mine', bound_principal_id: ALICE }),
    binding({ id: 'shared', bound_principal_id: null }),
  ]));
  const r = await resolver.resolveByKind(WS, 'google_workspace', null);
  assert.equal(r.ok, true);
  assert.equal(r.ok === true && r.binding.id, 'shared');
});
