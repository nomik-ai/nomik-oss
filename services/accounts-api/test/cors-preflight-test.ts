#!/usr/bin/env tsx
// accounts-api CORS preflight regression — locks the allow-list against the 2026-05-28 baggage
// incident: the Sentry browser SDK injects `sentry-trace` + `baggage` headers on every outbound
// fetch; if the preflight allow-list doesn't include them, the browser refuses the request and
// every login dies. accounts-api is the ONE backend with an explicit allowedHeaders list (the
// other 3 reflect the preflight's request-headers by default — see CORS_OPTIONS doc-comment in
// services/accounts-api/src/server.ts).
//
// Usage: pnpm --filter @agentworkspace/accounts-api run test:cors-preflight
// No infra needed — boots a throwaway express app with ONLY the cors middleware on a random port.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import http from 'http';

// The server module pulls in the validated config snapshot, whose schema
// REQUIRES jwt.privateKey/publicKey (no defaults) — a bare CI step env makes
// the import itself throw '[config] … jwt.privateKey: Required'. Generate a
// throwaway keypair BEFORE the (now dynamic) import — the same pre-import
// pattern as auth-http-test; this gate only cares about CORS_OPTIONS.
const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PRIVATE_KEY = process.env.JWT_PRIVATE_KEY || TEST_PRIVATE_KEY;
process.env.JWT_PUBLIC_KEY = process.env.JWT_PUBLIC_KEY || TEST_PUBLIC_KEY;

let CORS_OPTIONS: import('cors').CorsOptions;
before(async () => {
  ({ CORS_OPTIONS } = await import('../src/server'));
});

function preflight(port: number, requestHeaders: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, method: 'OPTIONS', path: '/v1/auth/login',
      headers: {
        // workspace-web (:3105) — the single allowed default origin since console-web
        // was retired (default.yaml: origins: ${ALLOWED_ORIGINS:-http://localhost:3105}).
        Origin: 'http://localhost:3105',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': requestHeaders,
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function startApp(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const app = express();
    app.use(cors(CORS_OPTIONS));
    app.options('/v1/auth/login', (_req, res) => res.status(204).end());
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test('CORS preflight: baggage + sentry-trace headers are allowed (Sentry browser SDK contract)', async () => {
  const { port, close } = await startApp();
  try {
    const r = await preflight(port, 'content-type, baggage, sentry-trace');
    assert.equal(r.status, 204, 'preflight must succeed');
    const allow = String(r.headers['access-control-allow-headers'] ?? '');
    assert.ok(/baggage/i.test(allow), `Access-Control-Allow-Headers must include 'baggage' (the 2026-05-28 incident header), got: ${allow}`);
    assert.ok(/sentry-trace/i.test(allow), `Access-Control-Allow-Headers must include 'sentry-trace', got: ${allow}`);
  } finally { await close(); }
});

test('CORS preflight: X-Workspace-Id is allowed (identity contract)', async () => {
  const { port, close } = await startApp();
  try {
    const r = await preflight(port, 'content-type, x-workspace-id');
    assert.equal(r.status, 204);
    const allow = String(r.headers['access-control-allow-headers'] ?? '');
    assert.ok(/x-workspace-id/i.test(allow), `Access-Control-Allow-Headers must include 'X-Workspace-Id', got: ${allow}`);
  } finally { await close(); }
});

test('CORS preflight: credentials + the allowed origin are reflected (cookie cross-origin)', async () => {
  const { port, close } = await startApp();
  try {
    const r = await preflight(port, 'content-type');
    assert.equal(r.status, 204);
    assert.equal(r.headers['access-control-allow-credentials'], 'true',
      'credentials:true is required for httpOnly session cookies cross-origin');
    assert.equal(r.headers['access-control-allow-origin'], 'http://localhost:3105',
      'origin reflection must match the requesting Origin header');
  } finally { await close(); }
});

test('CORS preflight: a NON-allowlisted origin is rejected', async () => {
  const { port, close } = await startApp();
  try {
    const r: { status: number; headers: Record<string, string | string[] | undefined> } = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port, method: 'OPTIONS', path: '/v1/auth/login',
        headers: {
          Origin: 'http://evil.example.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers })); });
      req.on('error', reject);
      req.end();
    });
    // cors() returns 204 but omits the Access-Control-Allow-Origin header for non-allowlisted
    // origins — the browser then refuses the actual request. That's the contract.
    assert.equal(r.headers['access-control-allow-origin'], undefined,
      'non-allowlisted origin must NOT receive an Access-Control-Allow-Origin echo');
  } finally { await close(); }
});
