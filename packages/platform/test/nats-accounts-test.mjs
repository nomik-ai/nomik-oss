#!/usr/bin/env node
// WS-ISO PR4 P3 — NATS account-per-tenant utility crypto contract.
//
// Pure crypto checks (no live broker). Asserts:
//   1. Operator/account/user generation produces well-formed identities.
//   2. The chain decodes correctly: operator self-signed, account signed by op,
//      user signed by account.
//   3. The .creds round-trip: writing then parsing recovers the user pubkey.
//   4. Two accounts minted from the same operator have DIFFERENT seeds + JWTs
//      (no accidental collision when minting many workspaces).
//   5. Two users minted from the same account are likewise distinct.

import { decode } from '@nats-io/jwt';
import {
  generateOperator,
  generateAccount,
  generateUser,
  inspectCreds,
  workspaceScopedUserPermissions,
  agentPrincipalScopedUserPermissions,
} from '../dist/nats-accounts/index.js';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'} ${msg}`); if (!cond) failures++; };

async function main() {
  // ── Leg 1: operator self-signed ───────────────────────────────────────────
  const op = await generateOperator('agentworkspace-dev-operator');
  ok(op.publicKey.startsWith('O'), `operator public key has "O" prefix (got "${op.publicKey[0]}")`);
  ok(op.seed.startsWith('SO'), `operator seed has "SO" prefix (got "${op.seed.slice(0, 2)}")`);
  ok(typeof op.jwt === 'string' && op.jwt.split('.').length === 3, 'operator JWT is well-formed (3 parts)');

  const opClaim = decode(op.jwt);
  ok(opClaim.iss === op.publicKey, 'operator JWT is self-signed (iss = own pubkey)');
  ok(opClaim.sub === op.publicKey, 'operator JWT sub = own pubkey');

  // ── Leg 2: account signed by operator ─────────────────────────────────────
  const wsA = 'workspace-a-2026';
  const acctA = await generateAccount(op.seed, wsA);
  ok(acctA.publicKey.startsWith('A'), `account public key has "A" prefix (got "${acctA.publicKey[0]}")`);
  ok(acctA.seed.startsWith('SA'), `account seed has "SA" prefix (got "${acctA.seed.slice(0, 2)}")`);
  ok(acctA.name === `ws-${wsA}`, `account name defaults to ws-<id> (got "${acctA.name}")`);

  const acctClaim = decode(acctA.jwt);
  ok(acctClaim.iss === op.publicKey, 'account JWT is signed by the operator');
  ok(acctClaim.sub === acctA.publicKey, 'account JWT sub = account pubkey');

  // ── Leg 3: user signed by account, .creds round-trip ──────────────────────
  const principalA = 'user-alice-2026';
  const userA = await generateUser(acctA.seed, principalA);
  ok(userA.publicKey.startsWith('U'), `user public key has "U" prefix (got "${userA.publicKey[0]}")`);
  ok(userA.seed.startsWith('SU'), `user seed has "SU" prefix (got "${userA.seed.slice(0, 2)}")`);
  ok(typeof userA.creds === 'string' && userA.creds.includes('-----BEGIN NATS USER JWT-----'), '.creds contains JWT block header');
  ok(userA.creds.includes('-----BEGIN USER NKEY SEED-----'), '.creds contains NKEY SEED block header');

  const userClaim = decode(userA.jwt);
  ok(userClaim.iss === acctA.publicKey, 'user JWT is signed by the account');
  ok(userClaim.sub === userA.publicKey, 'user JWT sub = user pubkey');

  const parsed = await inspectCreds(userA.creds);
  ok(parsed.userPublicKey === userA.publicKey, '.creds round-trip recovers user pubkey');
  ok(parsed.accountId === acctA.publicKey, '.creds carries the account id (aid)');

  // ── Leg 4: no collisions across accounts/users ────────────────────────────
  const wsB = 'workspace-b-2026';
  const acctB = await generateAccount(op.seed, wsB);
  ok(acctB.seed !== acctA.seed, 'distinct workspaces → distinct account seeds');
  ok(acctB.publicKey !== acctA.publicKey, 'distinct workspaces → distinct account pubkeys');
  ok(acctB.jwt !== acctA.jwt, 'distinct workspaces → distinct account JWTs');

  const userA2 = await generateUser(acctA.seed, principalA);
  ok(userA2.seed !== userA.seed, 'two users in the same account get distinct seeds');
  ok(userA2.publicKey !== userA.publicKey, 'two users in the same account get distinct pubkeys');

  // ── Leg 5: cross-account user can't be conflated ──────────────────────────
  // A user signed by acctA must NOT decode as if signed by acctB.
  ok(decode(userA.jwt).iss === acctA.publicKey, 'wsA user JWT issuer = acctA');
  ok(decode(userA.jwt).iss !== acctB.publicKey, 'wsA user JWT issuer ≠ acctB');

  // ── Leg 6: SECURITY-SWEEP — agent-container permission grant tightening ────
  // The agent sandbox runs untrusted model output + can read its NATS_CREDS, so its grant must
  // (a) still allow its legit workspace-tree publish/subscribe + JS/KV plumbing, but
  // (b) DENY-publish the control-plane forge targets, and
  // (c) scope the cost ledger to its own workspace (not the broad cost.recorded.>).
  const wsP = 'workspace-perm-2026';
  const agentPerms = agentPrincipalScopedUserPermissions(wsP);
  const basePerms = workspaceScopedUserPermissions(wsP);
  const pubAllow = agentPerms.pub.allow ?? [];
  const pubDeny = agentPerms.pub.deny ?? [];
  const subAllow = agentPerms.sub.allow ?? [];

  // (a) legit pub/sub preserved — the workspace tree + plumbing the worker/mcp-server need.
  ok(pubAllow.includes(`t.${wsP}.>`), 'agent grant still ALLOWS publishing its workspace tree (inbox/dm/channel/activity)');
  ok(pubAllow.includes('$JS.API.>') && pubAllow.includes('$KV.>'), 'agent grant keeps JetStream/KV publish plumbing');
  ok(subAllow.includes(`t.${wsP}.>`), 'agent grant still SUBSCRIBES its workspace tree (inbox/control/persona)');
  ok(JSON.stringify(subAllow) === JSON.stringify(basePerms.sub.allow), 'subscribe set is UNCHANGED vs the base grant (no legit listener broken)');

  // (b) the forge targets are denied on PUBLISH (deny wins over the broad t.<ws>.> allow).
  ok(pubDeny.includes(`t.${wsP}.agents.approval.transition`), 'agent grant DENIES publishing approval.transition (the no-human-approval hire forge)');
  ok(pubDeny.includes(`t.${wsP}.agents.control.>`), 'agent grant DENIES publishing control.> (peer cancel/drain/wake forge)');
  // control.> covers control.all + control.<peer>.
  ok(pubDeny.some((d) => d === `t.${wsP}.agents.control.>`), 'control deny is a wildcard covering control.all + control.<peer>');

  // (c) cost ledger scoped to THIS workspace, not the cross-tenant cost.recorded.>
  ok(pubAllow.includes(`cost.recorded.${wsP}`), 'agent grant scopes cost ledger to its own workspace');
  ok(!pubAllow.includes('cost.recorded.>'), 'agent grant does NOT carry the broad cost.recorded.> (no cross-tenant ledger writes)');

  // the BASE singleton-service grant has NO deny (regression guard — we only tightened the agent one).
  ok(!('deny' in (basePerms.pub ?? {})) || (basePerms.pub.deny ?? []).length === 0, 'base singleton-service grant is unchanged (no deny added)');

  console.log(`\n${failures === 0 ? '🎉 NATS account-per-tenant crypto contract VERIFIED' : `⚠️  ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('TEST FATAL', e); process.exit(2); });
