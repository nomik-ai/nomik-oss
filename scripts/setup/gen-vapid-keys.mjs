#!/usr/bin/env node
// Generate a VAPID (Web Push) keypair for the NOTIFICATION-ENGINE push channel.
//
// VAPID keys are a P-256 (prime256v1) ECDSA keypair, base64url-encoded the way the
// Web Push spec + the `web-push` library + the browser's `applicationServerKey`
// all expect: public = base64url(0x04 || X || Y), private = base64url(d). This is
// exactly what `web-push generate-vapid-keys` emits — done here with pure Node
// crypto so it runs from the repo root with zero install.
//
// Usage:
//   node scripts/setup/gen-vapid-keys.mjs           # print env lines
//   node scripts/setup/gen-vapid-keys.mjs --json     # print JSON
//
// Then put VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY in services/accounts-api/.env
// (the public key is non-secret; the FE fetches it via GET /v1/me/push-config).
// The same VAPID_PUBLIC_KEY is also exposed to the browser — no separate FE copy.

import { generateKeyPairSync } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pubJwk = publicKey.export({ format: 'jwk' });
const privJwk = privateKey.export({ format: 'jwk' });

const x = Buffer.from(pubJwk.x, 'base64url');
const y = Buffer.from(pubJwk.y, 'base64url');
const publicB64u = Buffer.concat([Buffer.from([0x04]), x, y]).toString('base64url');
const privateB64u = privJwk.d; // already base64url, 32-byte scalar

if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify({ publicKey: publicB64u, privateKey: privateB64u }, null, 2) + '\n');
} else {
  process.stdout.write(
    [
      '# Web Push (VAPID) keys — NOTIFICATION-ENGINE push channel.',
      '# Add to services/accounts-api/.env. Public key is non-secret.',
      `VAPID_PUBLIC_KEY=${publicB64u}`,
      `VAPID_PRIVATE_KEY=${privateB64u}`,
      'VAPID_SUBJECT=mailto:support@nomik.ai',
      '',
    ].join('\n'),
  );
}
