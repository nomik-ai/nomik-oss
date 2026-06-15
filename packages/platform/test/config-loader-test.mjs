#!/usr/bin/env node
// Contract tests for the committed per-env config loader (loadConfig.ts).
//
// Proves: deep-merge precedence (default ← env ← local), ${VAR}/${VAR:-default}
// interpolation, arrays-replace, whole-token-unset → undefined (clean zod
// required error), and FAIL-FAST validation naming the offending path.
// See docs/specs/CONFIG-SYSTEM.md.
//
//   pnpm --filter @nomik/platform run test:config-loader

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';

import {
  loadServiceConfig,
  deepMerge,
  interpolate,
  findConfigDir,
  __resetConfigCache,
  zBool,
  zStringArray,
} from '@nomik/platform';

function mkConfigDir(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-test-'));
  const dir = path.join(root, 'config');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), body, 'utf8');
  }
  return dir;
}

test('deepMerge: override wins, nested merges, arrays replace', () => {
  const base = { a: 1, nested: { x: 1, y: 2 }, list: [1, 2, 3] };
  const over = { a: 2, nested: { y: 9, z: 3 }, list: [9] };
  assert.deepEqual(deepMerge(base, over), {
    a: 2,
    nested: { x: 1, y: 9, z: 3 },
    list: [9],
  });
});

test('interpolate: ${VAR}, ${VAR:-default}, embedded, whole-token-unset → undefined', () => {
  const env = { HOST: 'db.internal', EMPTY: '' };
  assert.equal(interpolate('${HOST}', env), 'db.internal');
  assert.equal(interpolate('${MISSING:-fallback}', env), 'fallback');
  assert.equal(interpolate('postgres://${HOST}:5432/x', env), 'postgres://db.internal:5432/x');
  // whole-token, unset var, no default → undefined (key dropped)
  const obj = interpolate({ a: '${MISSING}', b: '${HOST}' }, env);
  assert.deepEqual(obj, { b: 'db.internal' });
  // embedded unset → empty string
  assert.equal(interpolate('x=${MISSING}', env), 'x=');
});

test('loadServiceConfig: default ← env ← local precedence + secret from ${VAR}', () => {
  __resetConfigCache();
  const dir = mkConfigDir({
    'default.yaml': 'port: 3000\nhost: localhost\nsecret: ${MY_SECRET}\n',
    'development.yaml': 'host: dev.local\n',
    'local.yaml': 'port: 9999\n',
  });
  const schema = z.object({
    port: z.coerce.number(),
    host: z.string(),
    secret: z.string(),
  });
  const cfg = loadServiceConfig({
    service: 'test-svc',
    configDir: dir,
    schema,
    env: { APP_ENV: 'dev', MY_SECRET: 's3cr3t' },
  });
  assert.equal(cfg.port, 9999); // local wins
  assert.equal(cfg.host, 'dev.local'); // env layer over default
  assert.equal(cfg.secret, 's3cr3t'); // ${VAR} from env
});

test('loadServiceConfig: APP_ENV selects the env layer', () => {
  __resetConfigCache();
  const dir = mkConfigDir({
    'default.yaml': 'tier: base\n',
    'production.yaml': 'tier: prod\n',
    'development.yaml': 'tier: dev\n',
  });
  const schema = z.object({ tier: z.string() });
  const prod = loadServiceConfig({ service: 's', configDir: dir, schema, env: { APP_ENV: 'production' } });
  assert.equal(prod.tier, 'prod');
});

test('loadServiceConfig: missing required (unset ${VAR}) fails fast, names the path', () => {
  __resetConfigCache();
  const dir = mkConfigDir({ 'default.yaml': 'token: ${REQUIRED_SECRET}\n' });
  const schema = z.object({ token: z.string() });
  assert.throws(
    () => loadServiceConfig({ service: 'svc-x', configDir: dir, schema, env: { APP_ENV: 'production' } }),
    (err) => /svc-x/.test(err.message) && /token/.test(err.message)
  );
});

test('zBool: real bool, YAML numeric 1/0, and string "true"/"1"', () => {
  assert.equal(zBool.parse(true), true);
  assert.equal(zBool.parse(false), false);
  assert.equal(zBool.parse(1), true);   // YAML `ssl: 1`
  assert.equal(zBool.parse(0), false);  // YAML `ssl: 0`
  assert.equal(zBool.parse('true'), true);
  assert.equal(zBool.parse('1'), true);
  assert.equal(zBool.parse('false'), false);
});

test('zStringArray: real list, comma-string, and single value', () => {
  assert.deepEqual(zStringArray.parse(['a', 'b']), ['a', 'b']);
  assert.deepEqual(zStringArray.parse('a, b ,c'), ['a', 'b', 'c']); // interpolated ${ALLOWED_ORIGINS}
  assert.deepEqual(zStringArray.parse('solo'), ['solo']);
});

test('loadServiceConfig: development.yaml selected for APP_ENV=dev (full-name alias)', () => {
  __resetConfigCache();
  const dir = mkConfigDir({
    'default.yaml': 'tier: base\n',
    'development.yaml': 'tier: development-file\n', // canonical AppEnv "dev" -> development.yaml
  });
  const cfg = loadServiceConfig({ service: 's', configDir: dir, schema: z.object({ tier: z.string() }), env: { APP_ENV: 'dev' } });
  assert.equal(cfg.tier, 'development-file');
});

test('findConfigDir: ascends to the service-root config/ dir', () => {
  const dir = mkConfigDir({ 'default.yaml': 'a: 1\n' });
  const svcRoot = path.dirname(dir);
  // Simulate a compiled module at <root>/dist/config — should still find <root>/config
  const fakeDist = path.join(svcRoot, 'dist', 'config');
  fs.mkdirSync(fakeDist, { recursive: true });
  assert.equal(findConfigDir(fakeDist), dir);
});
