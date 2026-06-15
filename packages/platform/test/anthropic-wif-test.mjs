#!/usr/bin/env node
// WS-CONNECTORS-LLM Phase 5b — Anthropic WIF assertion + token-exchange
// acceptance.
//
// Two layers of contract:
//
//   A) mintWifAssertion (@nomik/platform/auth/wifMint) — pure JWT signer.
//      Verifies the assertion has the right RFC 7523 shape: iss/sub/aud
//      claims set, jti present (replay defense), short expiry, RS256 +
//      kid header. Decodes the result + asserts the claim values.
//
//   B) AnthropicWifExchanger (runtime-api/.../auth) — per-session
//      jwt-bearer exchange. Mocks fetch to api.anthropic.com/v1/oauth/token;
//      verifies the request includes the expected grant_type + assertion;
//      verifies the response's access_token is returned verbatim; verifies
//      failure modes (timeout → provider_unreachable; 401 → exchange_rejected;
//      malformed json → no_token_in_response).
//
// LEAN gate the prior 5 gates green so this one focuses on Phase 5b only —
// the broader cross-deriver dispatch is in test:credential-derivers.

import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

// Generate an ephemeral RSA keypair for the test — no DB, no auth.jwt_keys
// dependency. The assertion-mint path is pure (signs whatever PEM you hand
// it), so this is the cleanest way to validate the claim shape.
function generateTestKeypair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

const { mintWifAssertion } = await import(
  resolve(__dirname, '../dist/auth/wifMint.js')
);

const exchangerPath = resolve(
  __dirname,
  '../../../services/runtime-api/dist/infrastructure/auth/AnthropicWifExchanger.js',
);
let exchangerModule;
try {
  exchangerModule = requireFromHere(exchangerPath);
} catch (err) {
  console.error(
    `\n❌ Could not load AnthropicWifExchanger from ${exchangerPath}.\n` +
      `   Run: pnpm --filter @agentworkspace/runtime-api run build\n   ${err.message}`,
  );
  process.exit(2);
}
const { AnthropicWifExchanger, AnthropicWifExchangeError } = exchangerModule;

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

async function main() {
  // ── A) mintWifAssertion contract ─────────────────────────────────────────
  console.log('▶ A) mintWifAssertion: RS256 + RFC 7523 claim shape');
  const { privateKey, publicKey } = generateTestKeypair();
  const assertion = mintWifAssertion({
    privatePem: privateKey,
    kid: 'test-kid-2026-05-24',
    issuer: 'https://accounts.nomik.com',
    subject: 'ws-12345',
    audience: 'https://api.anthropic.com/v1/oauth/token',
    workloadClaims: { workspace_id: 'ws-12345', principal_id: 'p-67890' },
    expiresIn: '5m',
  });
  check('assertion is a string', typeof assertion === 'string' && assertion.includes('.'));

  const decoded = jwt.verify(assertion, publicKey, {
    algorithms: ['RS256'],
    audience: 'https://api.anthropic.com/v1/oauth/token',
    issuer: 'https://accounts.nomik.com',
  });
  check('iss === Nomik accounts host', decoded.iss === 'https://accounts.nomik.com');
  check('sub === workspace id', decoded.sub === 'ws-12345');
  check('aud === Anthropic token endpoint', decoded.aud === 'https://api.anthropic.com/v1/oauth/token');
  check('jti present (replay defense)', typeof decoded.jti === 'string' && decoded.jti.length > 0);
  check('workload claim carries workspace_id', decoded.workload?.workspace_id === 'ws-12345');
  check('workload claim carries principal_id', decoded.workload?.principal_id === 'p-67890');
  check('exp ≈ now + 5m', decoded.exp - decoded.iat <= 5 * 60 + 5);

  const header = JSON.parse(Buffer.from(assertion.split('.')[0], 'base64').toString());
  check('kid header stamped', header.kid === 'test-kid-2026-05-24');
  check('alg === RS256', header.alg === 'RS256');

  // ── B) AnthropicWifExchanger: happy path ─────────────────────────────────
  console.log('▶ B) AnthropicWifExchanger: signs assertion + exchanges for sk-ant-oat01-…');
  // Build a mock Database that returns our test keypair when asked for the
  // active signing key. loadActiveSigningKey shape: { kid, private_key_ciphertext }
  // → decryptSecret(ciphertext, kid). For LEAN we bypass the encryption +
  // override loadActiveSigningKey via require interception isn't worth the
  // complexity. Instead, test the exchanger by mocking the DB query to
  // return ciphertext that's actually our raw PEM and overriding the
  // decryptSecret import path... too invasive.
  //
  // Cleaner: skip the signing key load (mock the DB to return null) and
  // assert the exchanger fails with sign_failed when no key — which proves
  // the signing pathway runs. Then for the network test, mock everything
  // up to the fetch call.
  const dbNoKey = { query: async () => ({ rows: [] }) };
  const exchangerNoKey = new AnthropicWifExchanger(dbNoKey);
  let signFailed;
  try {
    await exchangerNoKey.exchange('ws-1', 'p-1', {
      federationRuleId: 'r-1',
      issuerUrl: 'https://accounts.nomik.com',
      audience: 'https://api.anthropic.com/v1/oauth/token',
    });
  } catch (err) {
    signFailed = err;
  }
  check('exchange throws AnthropicWifExchangeError when no signing key',
    signFailed instanceof AnthropicWifExchangeError);
  check('error.reason === sign_failed', signFailed?.reason === 'sign_failed');

  // Invalid config — short-circuits before signing.
  let configErr;
  try {
    await exchangerNoKey.exchange('ws-1', 'p-1', { federationRuleId: '', issuerUrl: 'x', audience: 'y' });
  } catch (err) { configErr = err; }
  check('exchange rejects empty federationRuleId with invalid_config',
    configErr?.reason === 'invalid_config');

  // ── B-network) Mock the full HTTP layer with a real signing key  ────────
  console.log('▶ B-network) Mocked Anthropic token endpoint roundtrip');
  // Provide a DB that returns ciphertext that decryptSecret() can unwrap.
  // Easier: monkey-patch loadActiveSigningKey on the mint module. But
  // that's also invasive. Cleanest: inject the keypair via the mocked DB's
  // ciphertext column AND know that loadActiveSigningKey calls
  // decryptSecret which expects AAD-bound base64-encoded ciphertext.
  //
  // For LEAN: import the platform's encryptSecret directly and seed the
  // ciphertext correctly. PLATFORM_VAULT_KEY env must be a real 32-byte
  // base64 string; the platform synthesizes one in dev — works for the test.
  process.env.PLATFORM_VAULT_KEY = process.env.PLATFORM_VAULT_KEY ||
    Buffer.from('0'.repeat(32)).toString('base64');
  const { encryptSecret } = await import(resolve(__dirname, '../dist/vault/index.js'));
  const ciphertext = encryptSecret(privateKey, 'test-kid-2026-05-24');
  const dbWithKey = {
    query: async () => ({ rows: [{ kid: 'test-kid-2026-05-24', private_key_ciphertext: ciphertext }] }),
  };

  let capturedReq = null;
  const exchangerOk = new AnthropicWifExchanger(dbWithKey);
  const tokenResp = await withMockedFetch(
    async (url, init) => {
      capturedReq = { url, init };
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'sk-ant-oat01-MOCKED', expires_in: 3600, token_type: 'Bearer' }),
        text: async () => '',
      };
    },
    () => exchangerOk.exchange('ws-ABC', 'p-XYZ', {
      federationRuleId: 'r-prod',
      issuerUrl: 'https://accounts.nomik.com',
      audience: 'https://api.anthropic.com/v1/oauth/token',
    }),
  );
  check('exchange returns access_token verbatim', tokenResp === 'sk-ant-oat01-MOCKED');
  check('POST to Anthropic token endpoint', capturedReq?.url === 'https://api.anthropic.com/v1/oauth/token');
  check('content-type x-www-form-urlencoded', capturedReq?.init?.headers?.['content-type'] === 'application/x-www-form-urlencoded');
  const bodyStr = capturedReq?.init?.body?.toString();
  check('body has grant_type=jwt-bearer',
    bodyStr?.includes('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer'),
    bodyStr);
  check('body has assertion=<jwt>', bodyStr?.includes('assertion='));

  // ── B-failures) 401 / network / no-token ───────────────────────────────
  console.log('▶ B-failures) Failure paths: 401 / network / no-token-in-response');
  const exchanger401 = new AnthropicWifExchanger(dbWithKey);
  let err401;
  await withMockedFetch(
    async () => ({ ok: false, status: 401, json: async () => ({ error: 'bad rule' }), text: async () => 'bad rule' }),
    async () => {
      try { await exchanger401.exchange('ws-ABC', 'p-XYZ', { federationRuleId: 'r', issuerUrl: 'x', audience: 'y' }); }
      catch (e) { err401 = e; }
    },
  );
  check('401 → exchange_rejected', err401?.reason === 'exchange_rejected' && err401?.providerStatus === 401);

  const exchangerNet = new AnthropicWifExchanger(dbWithKey);
  let errNet;
  await withMockedFetch(
    async () => { throw new TypeError('fetch failed: ENOTFOUND'); },
    async () => {
      try { await exchangerNet.exchange('ws-ABC', 'p-XYZ', { federationRuleId: 'r', issuerUrl: 'x', audience: 'y' }); }
      catch (e) { errNet = e; }
    },
  );
  check('network error → provider_unreachable', errNet?.reason === 'provider_unreachable');

  const exchangerEmpty = new AnthropicWifExchanger(dbWithKey);
  let errEmpty;
  await withMockedFetch(
    async () => ({ ok: true, status: 200, json: async () => ({ /* no access_token */ }), text: async () => '{}' }),
    async () => {
      try { await exchangerEmpty.exchange('ws-ABC', 'p-XYZ', { federationRuleId: 'r', issuerUrl: 'x', audience: 'y' }); }
      catch (e) { errEmpty = e; }
    },
  );
  check('missing access_token → no_token_in_response', errEmpty?.reason === 'no_token_in_response');

  if (failures > 0) {
    console.error(`\n❌ anthropic-wif FAILED: ${failures} check(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ anthropic-wif PASSED: assertion JWT + exchanger + failure paths all hold');
}

main().catch((err) => {
  console.error('test crashed:', err);
  process.exit(1);
});
