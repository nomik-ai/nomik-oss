#!/usr/bin/env node
// WS-CONNECTORS-LLM Phase 5c — Vertex WIF 2-hop exchange acceptance.
//
// Verifies the per-session token exchange (sibling of anthropic-wif-test.mjs):
//   • Hop 1 — STS token exchange (RFC 8693)
//   • Hop 2 — SA impersonation via iamcredentials
//
// Each hop is mocked separately; the test asserts request shape + token
// flow + per-hop failure paths surface the right typed error.

import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import crypto from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

const exchangerPath = resolve(
  __dirname,
  '../../../services/runtime-api/dist/infrastructure/auth/VertexWifExchanger.js',
);
let exchangerModule;
try {
  exchangerModule = requireFromHere(exchangerPath);
} catch (err) {
  console.error(
    `\n❌ Could not load VertexWifExchanger from ${exchangerPath}.\n` +
      `   Run: pnpm --filter @agentworkspace/runtime-api run build\n   ${err.message}`,
  );
  process.exit(2);
}
const { VertexWifExchanger, VertexWifExchangeError } = exchangerModule;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

function withMockedFetch(handler, body) {
  const orig = globalThis.fetch;
  globalThis.fetch = handler;
  return body().finally(() => { globalThis.fetch = orig; });
}

function generateTestKeypair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

const STS = 'https://sts.googleapis.com/v1/token';
const IAM_PREFIX = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/';

async function main() {
  // ── A) Invalid config — short-circuits before signing ────────────────────
  console.log('▶ A) Invalid config: missing fields throw invalid_config');
  const dbNoKey = { query: async () => ({ rows: [] }) };
  const exchangerNoKey = new VertexWifExchanger(dbNoKey);

  let err1;
  try {
    await exchangerNoKey.exchange('ws-1', 'p-1', {
      gcpProjectId: 'p', workloadIdentityPool: '', serviceAccountEmail: '', audience: '', issuerUrl: '',
    });
  } catch (e) { err1 = e; }
  check('empty config → invalid_config', err1?.reason === 'invalid_config');

  // ── B) No signing key → sign_failed ──────────────────────────────────────
  console.log('▶ B) No active signing key → sign_failed');
  let err2;
  try {
    await exchangerNoKey.exchange('ws-1', 'p-1', {
      gcpProjectId: 'p',
      workloadIdentityPool: 'https://iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/prov',
      serviceAccountEmail: 'sa@p.iam.gserviceaccount.com',
      audience: 'https://iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/prov',
      issuerUrl: 'https://accounts.nomik.com',
    });
  } catch (e) { err2 = e; }
  check('no signing key → sign_failed', err2?.reason === 'sign_failed');

  // Set up a real keypair + a DB stub that returns encrypted ciphertext for it.
  process.env.PLATFORM_VAULT_KEY = process.env.PLATFORM_VAULT_KEY ||
    Buffer.from('0'.repeat(32)).toString('base64');
  const { encryptSecret } = await import(resolve(__dirname, '../dist/vault/index.js'));
  const { privateKey } = generateTestKeypair();
  const ciphertext = encryptSecret(privateKey, 'test-kid-vertex');
  const dbWithKey = {
    query: async () => ({ rows: [{ kid: 'test-kid-vertex', private_key_ciphertext: ciphertext }] }),
  };

  const VALID_CONFIG = {
    gcpProjectId: 'acme-test',
    workloadIdentityPool: 'https://iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/nomik/providers/nomik-oidc',
    serviceAccountEmail: 'vertex@acme-test.iam.gserviceaccount.com',
    audience: 'https://iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/nomik/providers/nomik-oidc',
    issuerUrl: 'https://accounts.nomik.com',
  };

  // ── C) Happy path: STS + impersonation roundtrip ─────────────────────────
  console.log('▶ C) Happy path: STS token + iamcredentials SA token returned');
  const requests = [];
  const exchangerHappy = new VertexWifExchanger(dbWithKey);
  const tokenOk = await withMockedFetch(
    async (url, init) => {
      requests.push({ url: String(url), init });
      if (String(url) === STS) {
        return {
          ok: true, status: 200,
          json: async () => ({ access_token: 'sts-federated-MOCK', expires_in: 3600 }),
          text: async () => '',
        };
      }
      if (String(url).startsWith(IAM_PREFIX) && String(url).endsWith(':generateAccessToken')) {
        return {
          ok: true, status: 200,
          json: async () => ({ accessToken: 'sa-impersonated-MOCK', expireTime: new Date(Date.now() + 3600_000).toISOString() }),
          text: async () => '',
        };
      }
      throw new Error(`unmocked URL: ${url}`);
    },
    () => exchangerHappy.exchange('ws-XYZ', 'p-ABC', VALID_CONFIG),
  );
  check('exchange returns impersonated SA token', tokenOk === 'sa-impersonated-MOCK');
  check('hop 1 hit STS endpoint', requests[0]?.url === STS);
  const stsBody = JSON.parse(requests[0]?.init?.body);
  check('STS body grant_type=token-exchange',
    stsBody.grantType === 'urn:ietf:params:oauth:grant-type:token-exchange');
  check('STS body audience = WIP provider URL', stsBody.audience === VALID_CONFIG.audience);
  check('STS body subjectTokenType=jwt',
    stsBody.subjectTokenType === 'urn:ietf:params:oauth:token-type:jwt');
  check('STS body has subject_token (assertion JWT)',
    typeof stsBody.subjectToken === 'string' && stsBody.subjectToken.includes('.'));
  check('STS body scope cloud-platform',
    stsBody.scope === 'https://www.googleapis.com/auth/cloud-platform');

  check(`hop 2 hit iamcredentials with sa email`,
    requests[1]?.url === `${IAM_PREFIX}${encodeURIComponent(VALID_CONFIG.serviceAccountEmail)}:generateAccessToken`);
  check('hop 2 Authorization: Bearer <federated-token>',
    requests[1]?.init?.headers?.authorization === 'Bearer sts-federated-MOCK');
  const impBody = JSON.parse(requests[1]?.init?.body);
  check('hop 2 body scope cloud-platform',
    Array.isArray(impBody.scope) && impBody.scope[0] === 'https://www.googleapis.com/auth/cloud-platform');

  // ── D) Failure paths per hop ─────────────────────────────────────────────
  console.log('▶ D) Failure paths: STS rejects / impersonation fails / network errors');

  // STS 401 — wrong audience / subject predicate / pool not trusting issuer.
  let errSts;
  await withMockedFetch(
    async (url) => {
      if (String(url) === STS) return { ok: false, status: 401, json: async () => ({}), text: async () => 'audience mismatch' };
      throw new Error('should not reach hop 2');
    },
    async () => {
      try { await new VertexWifExchanger(dbWithKey).exchange('ws-1', 'p-1', VALID_CONFIG); }
      catch (e) { errSts = e; }
    },
  );
  check('STS 401 → sts_rejected', errSts?.reason === 'sts_rejected' && errSts?.providerStatus === 401);

  // STS ok, impersonation 403 — SA can't be impersonated by federated identity.
  let errImp;
  await withMockedFetch(
    async (url) => {
      if (String(url) === STS) return { ok: true, status: 200, json: async () => ({ access_token: 'fed-ok' }), text: async () => '' };
      return { ok: false, status: 403, json: async () => ({}), text: async () => 'sa not impersonatable' };
    },
    async () => {
      try { await new VertexWifExchanger(dbWithKey).exchange('ws-1', 'p-1', VALID_CONFIG); }
      catch (e) { errImp = e; }
    },
  );
  check('impersonation 403 → impersonation_failed',
    errImp?.reason === 'impersonation_failed' && errImp?.providerStatus === 403);

  // STS network error.
  let errNet;
  await withMockedFetch(
    async () => { throw new TypeError('fetch failed: ENOTFOUND'); },
    async () => {
      try { await new VertexWifExchanger(dbWithKey).exchange('ws-1', 'p-1', VALID_CONFIG); }
      catch (e) { errNet = e; }
    },
  );
  check('network error → provider_unreachable', errNet?.reason === 'provider_unreachable');

  // STS 2xx but malformed body.
  let errEmpty;
  await withMockedFetch(
    async (url) => ({ ok: true, status: 200, json: async () => ({ /* no access_token */ }), text: async () => '{}' }),
    async () => {
      try { await new VertexWifExchanger(dbWithKey).exchange('ws-1', 'p-1', VALID_CONFIG); }
      catch (e) { errEmpty = e; }
    },
  );
  check('STS missing access_token → no_token_in_response',
    errEmpty?.reason === 'no_token_in_response');

  if (failures > 0) {
    console.error(`\n❌ vertex-wif FAILED: ${failures} check(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ vertex-wif PASSED: 2-hop exchange (STS + SA impersonation) + per-hop failure paths all hold');
}

main().catch((err) => {
  console.error('test crashed:', err);
  process.exit(1);
});
