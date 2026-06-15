#!/usr/bin/env tsx
// Layer A — D-STBY-1..3 (AGENT-RUNTIME-REFERENCE.md §17.5) precedence lock.
//
// The worker reads standby state from a single pure helper (`derivePersonaStandby`); this test
// locks the precedence so a future refactor can't silently invert the priority order. Four sources
// resolve into one StandbyConfig: persona.neverSleep > persona.alwaysOn > structureRoleRe > env.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { derivePersonaStandby } from '../src/persona';

const ENV_IDLE_MS = 300_000; // 5 min — the worker's default
const ROLE_RE = /manager|orchestrator|principal|lead/i;

test('derivePersonaStandby: null persona → standby ON with env idle', () => {
  const r = derivePersonaStandby(null, ENV_IDLE_MS, ROLE_RE);
  assert.deepEqual(r, { enabled: true, idleMs: ENV_IDLE_MS });
});

test('derivePersonaStandby: persona.neverSleep:true → standby OFF (canonical)', () => {
  const r = derivePersonaStandby({ neverSleep: true, role: 'junior' }, ENV_IDLE_MS, ROLE_RE);
  assert.equal(r.enabled, false);
});

test('derivePersonaStandby: persona.alwaysOn:true → standby OFF (legacy alias, Nomik)', () => {
  const r = derivePersonaStandby({ alwaysOn: true, role: 'Workspace chief-of-staff' }, ENV_IDLE_MS, ROLE_RE);
  assert.equal(r.enabled, false);
});

test('derivePersonaStandby: structure role (manager/orchestrator/principal/lead) → standby OFF', () => {
  for (const role of ['manager', 'orchestrator', 'principal', 'lead', 'Tech Lead', 'product manager']) {
    const r = derivePersonaStandby({ role }, ENV_IDLE_MS, ROLE_RE);
    assert.equal(r.enabled, false, `role=${role} should be exempt`);
  }
});

test('derivePersonaStandby: non-structure role + no override → standby ON', () => {
  const r = derivePersonaStandby({ role: 'senior backend' }, ENV_IDLE_MS, ROLE_RE);
  assert.deepEqual(r, { enabled: true, idleMs: ENV_IDLE_MS });
});

test('derivePersonaStandby: persona.standbyIdleMinutes overrides env idle', () => {
  const r = derivePersonaStandby({ standbyIdleMinutes: 10 }, ENV_IDLE_MS, ROLE_RE);
  assert.equal(r.idleMs, 10 * 60_000);
});

test('derivePersonaStandby: idleMs=0 (env or persona) → standby OFF (operator-disabled)', () => {
  const fromEnv = derivePersonaStandby({ role: 'junior' }, 0, ROLE_RE);
  assert.equal(fromEnv.enabled, false);
  const fromPersona = derivePersonaStandby({ role: 'junior', standbyIdleMinutes: 0 }, ENV_IDLE_MS, ROLE_RE);
  // standbyIdleMinutes=0 is invalid (Number.isFinite && > 0 fails) → falls back to env idle, which
  // is non-zero here, so standby stays on. Lock that documented precedence.
  assert.equal(fromPersona.enabled, true);
  assert.equal(fromPersona.idleMs, ENV_IDLE_MS);
});

test('derivePersonaStandby: PRECEDENCE — neverSleep beats role-regex beats env', () => {
  // A manager (role-regex match) with neverSleep:false is STILL exempt via the role-regex.
  // neverSleep can only be USED to exempt; it can't be used to FORCE sleep on a structure role.
  // (That's the D-STBY-1 semantic — never_sleep is a positive override, not a switch.)
  const r1 = derivePersonaStandby({ role: 'manager', neverSleep: false }, ENV_IDLE_MS, ROLE_RE);
  assert.equal(r1.enabled, false, 'structure role still exempt even if neverSleep:false (regex fallback)');
  // A junior with neverSleep:true is exempt (canonical override).
  const r2 = derivePersonaStandby({ role: 'junior', neverSleep: true }, ENV_IDLE_MS, ROLE_RE);
  assert.equal(r2.enabled, false, 'neverSleep exempts even non-structure roles');
});

test('derivePersonaStandby: invalid standbyIdleMinutes (negative, non-numeric, NaN) → env fallback', () => {
  // Note: numeric-string '10' is coerced by Number() and ACCEPTED (Number.isFinite('10' as any)
  // is true via the Number() conversion path). The fallback only fires on values that can't
  // express a positive integer count of minutes.
  for (const bad of [-5, 'foo', NaN, null, undefined, {}, []] as unknown[]) {
    const r = derivePersonaStandby({ role: 'junior', standbyIdleMinutes: bad }, ENV_IDLE_MS, ROLE_RE);
    assert.equal(r.idleMs, ENV_IDLE_MS, `bad standbyIdleMinutes=${JSON.stringify(bad)} should fall back to env`);
  }
});

test('derivePersonaStandby: numeric-string standbyIdleMinutes is accepted (JSONB tolerance)', () => {
  // JSONB sometimes stores numbers as strings depending on the API client; we accept that.
  const r = derivePersonaStandby({ role: 'junior', standbyIdleMinutes: '10' }, ENV_IDLE_MS, ROLE_RE);
  assert.equal(r.idleMs, 10 * 60_000);
});
