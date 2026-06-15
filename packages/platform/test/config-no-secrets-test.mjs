#!/usr/bin/env node
// Guard: a committed config/*.yaml must NEVER contain a real secret VALUE.
// Secrets belong in .env and are referenced from the YAML as ${VAR}. This test
// scans every committed per-env config file and fails if a secret-classified
// field carries a literal (non-${VAR}) value, or if any value looks like a
// well-known credential format (PEM, sk-…, whsec_…, AWS key, Slack token).
// It is the enforcement behind docs/specs/CONFIG-SYSTEM.md's core promise.
//
//   pnpm --filter @nomik/platform run test:config-no-secrets

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

const repoRoot = path.resolve(new URL('../../..', import.meta.url).pathname);
const servicesDir = path.join(repoRoot, 'services');

// Key names whose VALUE must be a ${VAR} placeholder (or a known dev default).
const SECRET_KEY = /(password|secret|token|seed|api[_-]?key|private[_-]?key|client[_-]?secret|webhook[_-]?secret|access[_-]?key)/i;
// Values that are obviously a real credential, regardless of key.
// NB: we deliberately do NOT flag PEM *public* keys — a public key is not a
// secret and is fine to commit (JWT_PUBLIC_KEY etc.).
const CREDENTIAL_VALUE = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // PEM private key
  /\bsk-[A-Za-z0-9]{20,}/,              // OpenAI-style secret key
  /\bwhsec_[A-Za-z0-9]{16,}/,           // Stripe/Svix webhook secret
  /\bAKIA[0-9A-Z]{16}\b/,               // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,     // Slack token
  /\brk_live_[A-Za-z0-9]{16,}/,         // Plaid live key
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,       // GitHub token (ghp_/gho_/ghu_/ghs_/ghr_)
  /\bAIza[A-Za-z0-9_-]{30,}/,           // Google API key
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT (3-part)
  /\$(2[abxy]|argon2[id]{0,2})\$/,      // bcrypt / argon2 password hash
  /:\/\/[^:@/\s]+:[^@/\s]{6,}@/,        // connection string with an embedded password
];
// The embedded-password regex is the LAST entry above; the env scan skips it when
// the DSN's password is an allowed dev literal (see connStringPasswordAllowed).
const CONN_STRING_RE_SOURCE = CREDENTIAL_VALUE[CREDENTIAL_VALUE.length - 1].source;
// Literal values that are allowed even for a secret-classified key (dev defaults
// that are committed on purpose so the stack boots on first checkout).
const ALLOWED_LITERALS = new Set(['postgres', '']);

// A connection string whose embedded password is itself an allowed dev literal
// (e.g. postgresql://app:postgres@localhost/db) is a committed dev default, not a
// leak. Pull the password out of the userinfo and check it against ALLOWED_LITERALS.
const CONN_STRING_PASSWORD = /:\/\/[^:@/\s]+:([^@/\s]+)@/;
function connStringPasswordAllowed(value) {
  const m = CONN_STRING_PASSWORD.exec(value);
  return !!m && ALLOWED_LITERALS.has(m[1]);
}

const isPlaceholder = (v) => /^\$\{.+\}$/.test(v.trim());

function* yamlFiles() {
  if (!fs.existsSync(servicesDir)) return;
  for (const svc of fs.readdirSync(servicesDir)) {
    const cfgDir = path.join(servicesDir, svc, 'config');
    if (!fs.existsSync(cfgDir)) continue;
    for (const f of fs.readdirSync(cfgDir)) {
      // local.yaml is git-ignored; *.example is a template, not loaded.
      if (!f.endsWith('.yaml') || f === 'local.yaml' || f.endsWith('.example')) continue;
      yield path.join(cfgDir, f);
    }
  }
}

// Committed env templates (.env.example / .env.template) and infra/env/*.env must
// never carry a real credential VALUE either — they're the most common accidental
// leak surface. We git-ls-files so only TRACKED files are scanned (a developer's
// real, git-ignored `.env` is never read).
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.wxt', '.output']);
function* envTemplateFiles() {
  const walk = function* (dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        yield* walk(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        const isTemplate = ent.name.endsWith('.env.example') || ent.name.endsWith('.env.template');
        const isInfraEnv = ent.name.endsWith('.env') && path.dirname(path.join(dir, ent.name)).endsWith(path.join('infra', 'env'));
        if (isTemplate || isInfraEnv) yield path.join(dir, ent.name);
      }
    }
  };
  yield* walk(repoRoot);
}

// PEM keypairs ship base64-wrapped in env files (JWT_PRIVATE_KEY etc.), so the
// raw `-----BEGIN … PRIVATE KEY-----` regex never sees them. Decode any base64ish
// value and re-test — this catches a wrapped private key of ANY header type and,
// because it keys off the decoded "PRIVATE KEY" text, never flags a public key.
const BASE64ISH = /^[A-Za-z0-9+/=\s]{40,}$/;
function decodeBase64Maybe(value) {
  if (!BASE64ISH.test(value)) return null;
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    // Reject garbage decodes (mostly non-printable) — only keep plausible text.
    return /[\x20-\x7e]/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

// Line-oriented secret scan for KEY=VALUE env files (same credential regexes as
// the YAML scan). A value that is empty, a ${VAR} placeholder, or an allowed dev
// literal does NOT flag — the point is to catch a committed real key.
function findEnvLeaks(contents, fileRel, out) {
  const lines = contents.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.trimStart().startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const value = line.slice(eq + 1).trim();
    if (value === '' || isPlaceholder(value) || ALLOWED_LITERALS.has(value)) continue;
    // Committed dev DSN defaults (embedded password = an allowed literal) are OK.
    const connAllowed = connStringPasswordAllowed(value);
    const key = line.slice(0, eq).trim();
    const decoded = decodeBase64Maybe(value);
    for (const re of CREDENTIAL_VALUE) {
      if (connAllowed && re.source === CONN_STRING_RE_SOURCE) continue;
      if (re.test(value) || (decoded && re.test(decoded))) {
        out.push(`${fileRel}:${i + 1}: ${key} looks like a real credential (${re})`);
        break; // one finding per line is enough
      }
    }
  }
}

function findLeaks(node, keyPath, fileRel, out) {
  if (typeof node === 'string') {
    const key = keyPath[keyPath.length - 1] ?? '';
    if (SECRET_KEY.test(key) && !isPlaceholder(node) && !ALLOWED_LITERALS.has(node.trim())) {
      out.push(`${fileRel}: ${keyPath.join('.')} = literal value on a secret-named field (use \${VAR})`);
    }
    for (const re of CREDENTIAL_VALUE) {
      if (re.test(node)) out.push(`${fileRel}: ${keyPath.join('.')} looks like a real credential (${re})`);
    }
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((v, i) => findLeaks(v, [...keyPath, String(i)], fileRel, out));
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) findLeaks(v, [...keyPath, k], fileRel, out);
  }
}

test('no committed config/*.yaml leaks a secret literal', () => {
  const leaks = [];
  let scanned = 0;
  for (const file of yamlFiles()) {
    scanned++;
    const parsed = parseYaml(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      findLeaks(parsed, [], path.relative(repoRoot, file), leaks);
    }
  }
  assert.ok(scanned > 0, 'expected to scan at least one config/*.yaml');
  assert.equal(leaks.length, 0, `secret literals found in committed config:\n  ${leaks.join('\n  ')}`);
});

test('no committed .env.example / .env.template / infra env leaks a credential', () => {
  const leaks = [];
  let scanned = 0;
  for (const file of envTemplateFiles()) {
    scanned++;
    findEnvLeaks(fs.readFileSync(file, 'utf8'), path.relative(repoRoot, file), leaks);
  }
  assert.ok(scanned > 0, 'expected to scan at least one .env.example/.env.template');
  assert.equal(leaks.length, 0, `committed env templates leak credentials:\n  ${leaks.join('\n  ')}`);
});

test('the guard actually catches a planted secret (self-test)', () => {
  const out = [];
  findLeaks({ database: { password: 'hunter2-real-secret' } }, [], 'fake.yaml', out); // secret-named literal
  findLeaks({ key: '-----BEGIN RSA PRIVATE KEY-----\nabc' }, [], 'fake.yaml', out);    // PEM private key
  findLeaks({ note: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' }, [], 'fake.yaml', out); // GitHub token by value
  findLeaks({ data: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij' }, [], 'fake.yaml', out); // JWT by value
  findLeaks({ dsn: 'postgresql://u:supersecretpw@db:5432/x' }, [], 'fake.yaml', out);  // embedded password
  // These must NOT flag:
  findLeaks({ token: '${MY_TOKEN}' }, [], 'fake.yaml', out);                  // placeholder
  findLeaks({ password: 'postgres' }, [], 'fake.yaml', out);                  // allowed dev default
  findLeaks({ publicKey: '-----BEGIN PUBLIC KEY-----\nabc' }, [], 'fake.yaml', out); // public key is NOT a secret
  assert.equal(out.length, 5, `guard should flag exactly the 5 planted secrets, got: ${out.join(' | ')}`);
});

test('the env scanner catches a planted credential incl. base64-wrapped PEM (self-test)', () => {
  const out = [];
  // base64-wrapped PRIVATE key (the exact leak shape that shipped in .env.template).
  const wrappedPriv = Buffer.from('-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\n').toString('base64');
  findEnvLeaks(`JWT_PRIVATE_KEY=${wrappedPriv}`, 'fake.env', out);            // 1: wrapped private key
  findEnvLeaks('OPENAI_KEY=sk-abcdefghijklmnopqrstuvwxyz0123', 'fake.env', out); // 2: sk- value
  findEnvLeaks('GH=ghp_0123456789abcdefghijklmnopqrstuvwxyz', 'fake.env', out);  // 3: GitHub token
  findEnvLeaks('RAW=-----BEGIN RSA PRIVATE KEY-----', 'fake.env', out);          // 4: raw PEM private key
  // These must NOT flag:
  findEnvLeaks('JWT_PUBLIC_KEY=' + Buffer.from('-----BEGIN PUBLIC KEY-----\nMIIabc\n').toString('base64'), 'fake.env', out); // base64 public key
  findEnvLeaks('JWT_PRIVATE_KEY=', 'fake.env', out);                            // empty value
  findEnvLeaks('TOKEN=${MY_TOKEN}', 'fake.env', out);                           // placeholder
  findEnvLeaks('POSTGRES_PASSWORD=postgres', 'fake.env', out);                  // allowed dev literal
  findEnvLeaks('# JWT_PRIVATE_KEY=sk-abcdefghijklmnopqrstuvwxyz0123', 'fake.env', out); // commented-out
  assert.equal(out.length, 4, `env scanner should flag exactly the 4 planted credentials, got: ${out.join(' | ')}`);
});
