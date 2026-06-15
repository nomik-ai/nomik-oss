#!/usr/bin/env node
// WS-ISO acceptance bullet #6 — `OPERATOR_ID is gone; all sessions carry
// {principal, workspaceId}`. WS1 removed the legacy single-operator identity
// in favor of the JWT userId. This test fails CI if anyone reintroduces the
// symbol anywhere in source (docs and this test file are excluded — docs
// legitimately reference the purge as history).
//
// Usage: pnpm --filter @nomik/platform run test:operator-id-purge

import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');

// Source scope only — docs/markdown/this-test are excluded by design.
const PATHSPEC = [
  'services/',
  'agent-runtime/',
  'apps/',
  'packages/',
  ':!docs/',
  ':!*.md',
  ':!packages/platform/test/operator-id-purge-test.mjs'
];

let out = '';
try {
  out = execSync(
    `git grep -nE 'OPERATOR_ID' -- ${PATHSPEC.map((p) => `'${p}'`).join(' ')}`,
    { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  );
} catch (e) {
  // git grep exits 1 when nothing matches — that's the success path.
  if (e.status !== 1) throw e;
  out = '';
}

if (out.trim()) {
  console.error('❌ OPERATOR_ID purge FAILED — found references in source:');
  console.error(out);
  console.error('WS1 removed the legacy single-operator identity (sessions carry {principal, workspaceId}).');
  console.error('Use req.user.id / req.principal instead. If your reference is documentation, move it under docs/ or *.md.');
  process.exit(1);
}

console.log('✅ OPERATOR_ID purge holds: no source references (sessions carry {principal, workspaceId})');
