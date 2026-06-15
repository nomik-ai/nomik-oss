#!/usr/bin/env node
// WS-ISO PR4 P3 phase 2c — CI bootstrap for an operator-mode NATS broker.
//
// Generates a fresh operator + system account + two test accounts (wsA, wsB)
// + their seeds, writes a nats-server config file with `operator:` +
// `resolver: { type: full, allow_delete: true }` + `resolver_preload:` for
// every account, and prints a JSON envelope of every secret on stdout for
// the CI step to capture into env vars.
//
// `type: full` (not MEMORY) is required so the GDPR eraser's pass-2 — publish
// `$SYS.REQ.CLAIMS.DELETE` to drop a workspace's account JWT — actually evicts
// the account. With MEMORY the broker rejects delete-requests; with full +
// allow_delete:true the request returns 200 and the account is gone from
// memory + the on-disk dir. resolver_preload still applies for full mode (it
// Store()s into whichever resolver is configured), so accounts are usable
// from boot without an external `nsc push` flow.
//
// Usage (in CI before starting NATS):
//   node packages/platform/test/_nats-ci-bootstrap.mjs <config-path>
//   # → writes <config-path>, prints JSON env block on stdout
//
// The JSON shape (parsed in the workflow):
//   {
//     "operatorSeed": "SO…",
//     "operatorPub": "O…",
//     "systemAccountSeed": "SA…",
//     "systemAccountPub": "A…",
//     "wsA": { "id": "ws-A", "accountSeed": "SA…", "accountPub": "A…", "accountJwt": "ey…" },
//     "wsB": { "id": "ws-B", "accountSeed": "SA…", "accountPub": "A…", "accountJwt": "ey…" }
//   }
//
// This script is **test-only** (CI-only) — it lives next to the test, never
// imported by runtime code.

import { writeFileSync } from 'node:fs';
import {
  generateOperator,
  generateAccount,
} from '../dist/nats-accounts/index.js';

const out = process.argv[2];
if (!out) {
  console.error('usage: _nats-ci-bootstrap.mjs <config-path>');
  process.exit(2);
}

const op = await generateOperator('ci-operator');
// NATS operator + JetStream mode REQUIRES a designated `system_account` (the
// broker uses it for internal subscriptions on $SYS.>). Its seed is exported
// so the GDPR eraser can mint a sys-user, connect, and publish CLAIMS.DELETE.
const sys = await generateAccount(op.seed, 'sys', { jetstream: false });
// Workspace IDs are free-form labels at the bootstrap level — accounts are
// identified at the broker by PUBLIC KEY, not name. The PG layer uses a
// separate UUID (gdpr-test mints one with crypto.randomUUID); the seed is
// AAD-bound to that UUID via encryptSecret(). Decoupled by design.
const wsA = { id: 'ci-ws-a' };
const wsB = { id: 'ci-ws-b' };
const acctA = await generateAccount(op.seed, wsA.id);
const acctB = await generateAccount(op.seed, wsB.id);

const conf = [
  `# WS-ISO PR4 P3 CI NATS config — operator + full resolver (allow_delete)`,
  `operator: "${op.jwt}"`,
  `system_account: ${sys.publicKey}`,
  `resolver: {`,
  `  type: full`,
  `  dir: "/data/jwt"`,
  `  allow_delete: true`,
  `  interval: "2m"`,
  `}`,
  `resolver_preload: {`,
  `  ${sys.publicKey}: "${sys.jwt}"`,
  `  ${acctA.publicKey}: "${acctA.jwt}"`,
  `  ${acctB.publicKey}: "${acctB.jwt}"`,
  `}`,
  `jetstream {`,
  `  store_dir: "/data"`,
  `}`,
  `http: 0.0.0.0:8222`,
  ``,
].join('\n');

writeFileSync(out, conf, { mode: 0o644 });

// Print the env block to stdout. The CI step parses it and exports via GITHUB_ENV.
process.stdout.write(JSON.stringify({
  operatorSeed: op.seed,
  operatorPub: op.publicKey,
  systemAccountSeed: sys.seed,
  systemAccountPub: sys.publicKey,
  wsA: { id: wsA.id, accountSeed: acctA.seed, accountPub: acctA.publicKey, accountJwt: acctA.jwt },
  wsB: { id: wsB.id, accountSeed: acctB.seed, accountPub: acctB.publicKey, accountJwt: acctB.jwt },
}));
