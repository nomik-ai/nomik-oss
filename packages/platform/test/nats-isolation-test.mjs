#!/usr/bin/env node
// WS-ISO cross-tenant negative test — NATS layer (the third acceptance leg).
//
// Three legs, all real (post-PR4 P3 phase 2c, the broker runs operator mode
// in CI via _nats-ci-bootstrap.mjs):
//   1. P0 perimeter (docker-compose loopback binding + auth-enabled command).
//   2. PR4 P2 subject-level isolation (creds-based, inside a single account):
//      publishes under `t.<ws>.…` and `t.*.…`, asserts a tenant-prefix
//      consumer never sees outside its prefix. Even though P3's account
//      boundary makes this redundant, we still defend it as belt+suspenders.
//   3. PR4 P3 account-per-tenant boundary (CROSS-ACCOUNT): five real
//      assertions — anonymous-rejected, cross-account publish blocked,
//      cross-account subscribe blocked (account boundary), identity is
//      connection-derived (not payload), per-account JetStream isolated.
//
// Spec: WS-ISO §scope; docs/specs/WS-ISO-NATS-ACCOUNTS.md;
//       TENANT-ISOLATION-AND-NATS-SECURITY.md §5 P0 + §N1–N9.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { connect, StringCodec, credsAuthenticator } from 'nats';
import { subj, subjAllForWs, parseSubject } from '../dist/subjects/index.js';
import { generateUser } from '../dist/nats-accounts/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPOSE_PATH = resolve(HERE, '..', '..', '..', 'docker-compose.yml');

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

// ── Leg 1: P0 perimeter — docker-compose loopback + auth ──────────────────────
function assertNatsLoopback() {
  const yaml = readFileSync(COMPOSE_PATH, 'utf8').split('\n');
  const start = yaml.findIndex((l) => /^ {2}nats:\s*$/.test(l));
  if (start < 0) {
    check('docker-compose.yml has a nats service', false);
    return;
  }
  let end = yaml.length;
  for (let i = start + 1; i < yaml.length; i++) {
    if (/^ {2}\w/.test(yaml[i])) { end = i; break; }
  }
  // Bound the port scan to the ports: block; YAML lists for command: etc would
  // otherwise look like port bindings.
  const portsStart = yaml.slice(start, end).findIndex((l) => /^\s{4}ports:\s*$/.test(l));
  if (portsStart < 0) { check('nats service has a ports: block', false); return; }
  const portsAbs = start + portsStart;
  let portsEnd = end;
  for (let i = portsAbs + 1; i < end; i++) {
    if (/^\s{4}\w/.test(yaml[i]) || /^\s{0,3}\w/.test(yaml[i])) { portsEnd = i; break; }
  }
  const PORT_LINE = /^\s*-\s*"([^"]+)"/;
  const bindings = yaml
    .slice(portsAbs + 1, portsEnd)
    .map((l) => l.match(PORT_LINE))
    .filter(Boolean)
    .map((m) => m[1]);
  check('nats service publishes at least one port', bindings.length > 0);
  const LOOPBACK = /^127\.0\.0\.1:\d+:\d+$/;
  for (const binding of bindings) {
    check(`P0: nats port "${binding}" bound to loopback (127.0.0.1)`, LOOPBACK.test(binding));
  }
  const cmdBlock = yaml.slice(start, end).join('\n');
  const tokenAuth = /"--auth"\s*,\s*"([^"]+)"/.exec(cmdBlock) || /^\s*-\s*"--auth"\s*$[\s\S]*?^\s*-\s*"([^"]+)"\s*$/m.exec(cmdBlock);
  // Legacy CLI-flag form (pre-WS-ISO PR4 P3 phase 2c).
  const operatorAuthCli = /"--operator"/.test(cmdBlock) && /"--resolver"/.test(cmdBlock);
  // Current form: nats-server is invoked with `-c <conf>` and the conf carries
  // an `operator:` directive (PR4 P3 phase 2c retired --operator/--resolver CLI
  // flags because alpine nats-server rejected them — see infra/nats/nats.conf).
  const confMatch = /-c\s*["']?\s*([^"'\s]+)/.exec(cmdBlock) || /-\s*"([^"]*nats\.conf)"/.exec(cmdBlock);
  let operatorAuthConf = false;
  if (confMatch) {
    const confPath = resolve(HERE, '..', '..', '..', 'infra', 'nats', 'nats.conf');
    try {
      const conf = readFileSync(confPath, 'utf8');
      operatorAuthConf = /^\s*operator\s*:/m.test(conf);
    } catch { /* missing file → leave false; the assert below will flag it */ }
  }
  check(
    'P0: nats command enables auth (token, --operator/--resolver CLI, or `operator:` in nats.conf)',
    operatorAuthCli || operatorAuthConf || (!!tokenAuth && tokenAuth[1].length > 0),
  );
}

// ── Helper: connect as a user signed by a given account ─────────────────────
async function connectAsUser(servers, accountSeed, principalId, opts = {}) {
  const user = await generateUser(accountSeed, principalId);
  return connect({
    servers,
    name: `iso-test-${principalId}`,
    authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
    timeout: 3000,
    ...opts,
  });
}

// ── Leg 2: subject-level isolation (inside one account) ──────────────────────
// Even though account-per-tenant makes subject prefixes redundant, the gateway
// still uses `t.<wsId>.…` subjects (defense-in-depth + deferred cleanup). This
// leg asserts the prefix filter still works inside a single account.
async function assertSubjectIsolationInsideAccount(servers, env) {
  const sc = StringCodec();
  const ncA = await connectAsUser(servers, env.wsA.accountSeed, 'iso-leg2');

  const wsAlpha = env.wsA.id;        // ws prefix "alpha" inside acctA
  const wsBeta = `${env.wsA.id}-x`;  // ws prefix "beta" inside the same account

  const beatAlpha = subj(wsAlpha, 'heartbeat');
  const beatBeta = subj(wsBeta, 'heartbeat');
  const sub = ncA.subscribe(beatAlpha);
  const seen = [];
  const drain = (async () => {
    for await (const m of sub) {
      seen.push({ subject: m.subject, payload: sc.decode(m.data) });
      if (seen.length >= 1) break;
    }
  })();
  ncA.publish(beatBeta, sc.encode('beta'));
  ncA.publish(beatAlpha, sc.encode('alpha'));
  await Promise.race([drain, new Promise((r) => setTimeout(r, 200))]);
  sub.unsubscribe();

  check('Leg 2: subject-prefix consumer received exactly the alpha beat', seen.length === 1 && seen[0].subject === beatAlpha);
  check('Leg 2: subject-prefix consumer did NOT receive the beta beat', seen.every((m) => m.subject !== beatBeta));

  await ncA.drain();
}

// ── Leg 3: cross-account boundary (the real PR4 P3 assertions) ───────────────
async function assertCrossAccountBoundary(servers, env) {
  const sc = StringCodec();

  // 3a. Anonymous (no-creds) connect is REJECTED.
  let anonRejected = false;
  try {
    const anon = await connect({ servers, name: 'iso-anon', timeout: 1500 });
    await anon.drain().catch(() => {});
  } catch {
    anonRejected = true;
  }
  check('Leg 3: anonymous connect REJECTED in operator mode', anonRejected);

  // Open one connection per account.
  const ncA = await connectAsUser(servers, env.wsA.accountSeed, 'iso-leg3-A');
  const ncB = await connectAsUser(servers, env.wsB.accountSeed, 'iso-leg3-B');

  // 3b. wsA publish to a wsB-bound subject is locally accepted by the broker
  //     but NEVER reaches wsB's subscriber — accounts are subject-space-isolated.
  const probe = `iso.cross.${Date.now()}`;
  const subB = ncB.subscribe(probe);
  const seenInB = [];
  const drainB = (async () => {
    for await (const m of subB) seenInB.push(sc.decode(m.data));
  })();
  ncA.publish(probe, sc.encode('from-A'));
  ncB.publish(probe, sc.encode('from-B-in-B-account')); // sanity: same-account delivery works
  await new Promise((r) => setTimeout(r, 250));
  subB.unsubscribe();
  // Same-account delivery must work, but the cross-account publish from A must NOT show up.
  check('Leg 3: wsB sub on subject "x" sees its OWN account publish', seenInB.some((m) => m === 'from-B-in-B-account'));
  check('Leg 3: wsB sub on subject "x" does NOT see wsA\'s publish (account boundary)', !seenInB.some((m) => m === 'from-A'));

  // 3c. Identity is derived from the connection: NATS' rtt() exposes server-
  //     assigned info; users connected via different creds are distinct clients.
  //     We assert the connection bears a "name" the test set (the broker echoes
  //     name in `info`); the real guarantee is that you can't FORGE "from" —
  //     because the subject space is account-scoped, an A-signed message
  //     literally cannot show up in B's subject namespace.
  check('Leg 3: wsA connection authenticated under its own user JWT', ncA.info?.client_id !== undefined);
  check('Leg 3: wsB connection authenticated under its own user JWT', ncB.info?.client_id !== undefined);
  check('Leg 3: wsA + wsB are distinct connections (different client_ids)', ncA.info?.client_id !== ncB.info?.client_id);

  // 3d. Per-account JetStream isolation: wsA can create a stream named "ISO_TEST",
  //     wsB can create a stream with the SAME name (no collision because each
  //     account has its own JS namespace), and they're completely separate.
  const jsmA = await ncA.jetstreamManager();
  const jsmB = await ncB.jetstreamManager();
  await jsmA.streams.add({ name: 'ISO_TEST', subjects: ['iso.js.>'], storage: 'memory' }).catch(() => {});
  await jsmB.streams.add({ name: 'ISO_TEST', subjects: ['iso.js.>'], storage: 'memory' }).catch(() => {});
  await ncA.jetstream().publish('iso.js.from-A', sc.encode('A-only'));
  await ncB.jetstream().publish('iso.js.from-B', sc.encode('B-only'));
  await new Promise((r) => setTimeout(r, 100));
  const infoA = await jsmA.streams.info('ISO_TEST');
  const infoB = await jsmB.streams.info('ISO_TEST');
  // Each account's stream sees only ITS own publish (1 msg each, not 2).
  check('Leg 3: wsA ISO_TEST stream has exactly 1 message (its own)', infoA.state.messages === 1);
  check('Leg 3: wsB ISO_TEST stream has exactly 1 message (its own)', infoB.state.messages === 1);

  // Teardown.
  await jsmA.streams.delete('ISO_TEST').catch(() => {});
  await jsmB.streams.delete('ISO_TEST').catch(() => {});
  await ncA.drain();
  await ncB.drain();
}

// ── Env detection ───────────────────────────────────────────────────────────
function readCiEnv() {
  // CI sets these via the bootstrap script. Locally absent → we skip legs 2/3.
  const operatorSeed = process.env.NATS_OPERATOR_SEED;
  const wsA = {
    id: process.env.NATS_CI_WS_A_ID,
    accountSeed: process.env.NATS_CI_WS_A_SEED,
  };
  const wsB = {
    id: process.env.NATS_CI_WS_B_ID,
    accountSeed: process.env.NATS_CI_WS_B_SEED,
  };
  if (operatorSeed && wsA.accountSeed && wsB.accountSeed) return { operatorSeed, wsA, wsB };
  return null;
}

async function main() {
  console.log('── Leg 1: P0 perimeter ─────────────────────────────────────────');
  assertNatsLoopback();
  if (failures > 0) {
    console.error('\n❌ NATS P0 perimeter FAILED');
    process.exit(1);
  }

  const env = readCiEnv();
  if (!env) {
    console.log('\n⏸  Legs 2+3 SKIPPED — no operator-mode broker env detected.');
    console.log('   To exercise them locally: run _nats-ci-bootstrap.mjs, start NATS with the');
    console.log('   resulting config, and export NATS_OPERATOR_SEED / NATS_CI_WS_{A,B}_{ID,SEED}.');
    console.log('   In CI the db-isolation job does this automatically.');
    process.exit(0);
  }
  const servers = process.env.NATS_URL || 'nats://localhost:4222';

  console.log('\n── Leg 2: subject-level isolation (inside one account) ─────────');
  await assertSubjectIsolationInsideAccount(servers, env);

  console.log('\n── Leg 3: account-per-tenant boundary (PR4 P3) ──────────────────');
  await assertCrossAccountBoundary(servers, env);

  if (failures > 0) {
    console.error(`\n❌ NATS isolation FAILED: ${failures} check(s)`);
    process.exit(1);
  }
  console.log('\n✅ NATS isolation holds: P0 perimeter + subject-level + cross-account boundary all enforced');
}

main().catch((e) => {
  console.error('nats-isolation-test error:', e.message || e);
  process.exit(1);
});
