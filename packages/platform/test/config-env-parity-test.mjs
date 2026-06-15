#!/usr/bin/env node
// Guard: every REQUIRED ${VAR} in a deployed-tier config (staging.yaml /
// production.yaml) must be SUPPLIED somewhere committed — either as a
// `<service>.<VAR>` line in infra/env/<env>.env (the per-env URL/CORS overlay)
// or in the curated COOLIFY_SUPPLIED allowlist below (values that legitimately
// live in the Coolify secret store: secrets + infra DB/NATS endpoints + a few
// optional/derived knobs).
//
// "Required" = a `${VAR}` token with NO `:-default` fallback. A token with a
// default (`${VAR:-x}`) is self-satisfying and is skipped.
//
// WHY: a `${VAR}` that is referenced but supplied NOWHERE resolves to empty at
// boot — exactly the silent drift that shipped broken CORS (`${APP_ORIGIN}`,
// never supplied — infra/env supplies `ALLOWED_ORIGINS`) and a broken DB host
// (`${DB_HOST}`, never supplied — Coolify supplies `POSTGRES_HOST`). This gate
// makes adding an unsupplied deploy var a CI failure, not a production surprise.
// It is the enforcement behind docs/specs/CONFIG-SYSTEM.md §"env↔YAML parity".
//
//   pnpm --filter @nomik/platform run test:config-env-parity

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

const repoRoot = path.resolve(new URL('../../..', import.meta.url).pathname);
const servicesDir = path.join(repoRoot, 'services');
const infraEnvDir = path.join(repoRoot, 'infra', 'env');
const DEPLOYED_ENVS = ['staging', 'production'];

// Vars supplied by the Coolify secret store (NOT infra/env) — secrets, the
// infra DB/NATS connection endpoints, and a few optional/derived knobs. A var
// here is "accounted for" even though it has no infra/env line. Keep curated:
// adding a name here is a conscious decision that the value lives in Coolify.
const COOLIFY_SUPPLIED = new Set([
  // Postgres connection (discrete fields + full-URL overrides) — secret store
  'POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD',
  'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD',
  'DATABASE_URL', 'SUPERUSER_DATABASE_URL', 'MIGRATION_DATABASE_URL', 'BACKOFFICE_TENANT_DATABASE_URL',
  // Keys / seeds / vault — always secret
  'JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY', 'BACKOFFICE_JWT_PRIVATE_KEY', 'BACKOFFICE_JWT_PUBLIC_KEY',
  'SERVICE_S2S_PRIVATE_KEY', 'SERVICE_S2S_PUBLIC_KEY',
  'NATS_OPERATOR_SEED', 'NATS_SYS_ACCOUNT_SEED', 'NATS_URL', 'NATS_MONITORING_URL',
  'PLATFORM_VAULT_KEY', 'CONNECTORS_OAUTH_STATE_SECRET', 'REDIS_URL',
  // Billing / voice / LLM — secret keys + deploy-specific redirect URLs
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
  'STRIPE_CHECKOUT_SUCCESS_URL', 'STRIPE_CHECKOUT_CANCEL_URL', 'STRIPE_PORTAL_RETURN_URL',
  'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'NOMIK_ORACLE_ANTHROPIC_KEY',
  // backoffice network gate — set in Coolify per host
  'BACKOFFICE_CF_ACCESS_TEAM', 'BACKOFFICE_CF_ACCESS_AUD', 'BACKOFFICE_IP_ALLOWLIST',
  // Optional / derived-from-request
  'PUBLIC_API_BASE_URL', 'WS3_API_URL',
]);

// A required token: ${VAR} with NO `:-default`. (Embedded or whole-string.)
const REQUIRED_TOKEN = /\$\{([A-Z0-9_]+)\}/g;
// A token WITH a default — we strip these first so `${VAR:-x}` never counts.
const DEFAULTED_TOKEN = /\$\{[A-Z0-9_]+:-[^}]*\}/g;

// All required (no-default) ${VAR} names referenced anywhere in a parsed YAML.
function requiredVars(node, out = new Set()) {
  if (typeof node === 'string') {
    const stripped = node.replace(DEFAULTED_TOKEN, '');
    let m;
    while ((m = REQUIRED_TOKEN.exec(stripped)) !== null) out.add(m[1]);
    REQUIRED_TOKEN.lastIndex = 0;
  } else if (Array.isArray(node)) {
    node.forEach((v) => requiredVars(v, out));
  } else if (node && typeof node === 'object') {
    Object.values(node).forEach((v) => requiredVars(v, out));
  }
  return out;
}

// Parse infra/env/<env>.env → Set of "<app>.<KEY>".
function infraEnvKeys(env) {
  const file = path.join(infraEnvDir, `${env}.env`);
  const keys = new Set();
  if (!fs.existsSync(file)) return keys;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const lhs = t.slice(0, eq).trim();
    if (lhs.includes('.')) keys.add(lhs); // <app>.<KEY>
  }
  return keys;
}

// Return the unsupplied required vars for one service+env.
function unsupplied(svc, env, yamlObj, infraKeys) {
  const out = [];
  for (const v of requiredVars(yamlObj)) {
    if (COOLIFY_SUPPLIED.has(v)) continue;
    if (infraKeys.has(`${svc}.${v}`)) continue;
    out.push(v);
  }
  return out;
}

function* deployedConfigs() {
  if (!fs.existsSync(servicesDir)) return;
  for (const svc of fs.readdirSync(servicesDir)) {
    for (const env of DEPLOYED_ENVS) {
      const file = path.join(servicesDir, svc, 'config', `${env}.yaml`);
      if (fs.existsSync(file)) yield { svc, env, file };
    }
  }
}

test('every required ${VAR} in staging/production config is supplied (infra/env or Coolify allowlist)', () => {
  const infraByEnv = Object.fromEntries(DEPLOYED_ENVS.map((e) => [e, infraEnvKeys(e)]));
  const gaps = [];
  let scanned = 0;
  for (const { svc, env, file } of deployedConfigs()) {
    scanned++;
    const parsed = parseYaml(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') continue;
    for (const v of unsupplied(svc, env, parsed, infraByEnv[env])) {
      gaps.push(`${svc}/config/${env}.yaml: \${${v}} is referenced but supplied NOWHERE ` +
        `— add \`${svc}.${v}=…\` to infra/env/${env}.env, or add ${v} to COOLIFY_SUPPLIED if it lives in the Coolify secret store`);
    }
  }
  assert.ok(scanned > 0, 'expected to scan at least one staging/production config');
  assert.equal(gaps.length, 0, `unsupplied deploy vars (would resolve EMPTY at boot):\n  ${gaps.join('\n  ')}`);
});

test('the guard actually catches an unsupplied var (self-test)', () => {
  const infra = new Set(['accounts-api.ALLOWED_ORIGINS']);
  // Bogus var, supplied nowhere → must be flagged.
  const bad = unsupplied('accounts-api', 'production',
    { cors: { origins: '${APP_ORIGIN}' }, database: { host: '${POSTGRES_HOST}' } }, infra);
  assert.deepEqual(bad, ['APP_ORIGIN'], `should flag exactly APP_ORIGIN, got: ${bad.join(',')}`);

  // All accounted for: infra/env, allowlist, and a `:-default` → zero gaps.
  const ok = unsupplied('accounts-api', 'production',
    { cors: { origins: '${ALLOWED_ORIGINS}' }, database: { host: '${POSTGRES_HOST}', port: '${DB_PORT:-5432}' } }, infra);
  assert.deepEqual(ok, [], `should flag nothing, got: ${ok.join(',')}`);
});
