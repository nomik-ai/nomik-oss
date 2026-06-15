#!/usr/bin/env tsx
// Layer A — test:toolplane-mirror-sync. ORACLE_AGENT-AS-ORACLE D-WARD-1.
//
// `agent-runtime/mcp-agent-server/oracle-tools.js` holds a plain-JS mirror of
// the tier→eager projection (because mcp-agent-server is outside the pnpm
// workspace and can't import the canonical TS). The mirror MUST agree with
// `src/eagerPolicy.ts` (the host-owned tier policy, §8) — drift here would mean Oracle's `agent_describe`
// reports a peer's eager set that doesn't match what the peer actually rides.
//
// This test reads both source files as text, parses the four readonly arrays
// out of each, and asserts they're set-equal. Cheap: no NATS, no Anthropic, no
// process boot — just two file reads + string parsing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOOL_PLANE_TS = resolve(__dirname, '../src/eagerPolicy.ts');
const ORACLE_JS = resolve(__dirname, '../../mcp-agent-server/oracle-tools.js');

/** Parse the first array literal AFTER the marker and return the set of quoted strings.
 *  Handles both TS (`const NAME: readonly string[] = [\n 'a', 'b' ]`) and JS
 *  (`NAME: Object.freeze([\n 'a', 'b' ])`). Two gotchas: TS's `readonly string[]`
 *  annotation contains the literal `[]` (must skip past it); the array body itself can
 *  be multi-line. Strategy: scan forward from the marker, find the first `[` that is
 *  immediately followed (after optional whitespace) by a quoted string — that's the
 *  array opener; `string[]` fails this check. Then find the matching `]`. */
function extractArray(source: string, marker: RegExp): Set<string> {
  const start = source.search(marker);
  assert.ok(start >= 0, `marker ${marker} not found in source`);
  // Find the first `[` followed by whitespace then a single/double quote — that's
  // a literal string-array opener, not a TS type annotation like `string[]`.
  const opener = /\[\s*['"]/g;
  opener.lastIndex = start;
  const m = opener.exec(source);
  assert.ok(m, `array opener not found after marker ${marker}`);
  const open = m.index;
  const close = source.indexOf(']', open + 1);
  assert.ok(close > open, `array close not found after marker ${marker}`);
  const body = source.slice(open + 1, close);
  return new Set(
    body.split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter((s) => s.length > 0),
  );
}

test('toolplane-mirror-sync: ALWAYS_EAGER (TS) === TIER_EAGER.ALWAYS (JS)', () => {
  const ts = readFileSync(TOOL_PLANE_TS, 'utf8');
  const js = readFileSync(ORACLE_JS, 'utf8');
  const tsSet = extractArray(ts, /const ALWAYS_EAGER:/);
  const jsSet = extractArray(js, /ALWAYS:\s*Object\.freeze\(/);
  assert.deepEqual([...tsSet].sort(), [...jsSet].sort(),
    'ALWAYS_EAGER drift between toolPlane.ts and oracle-tools.js');
});

test('toolplane-mirror-sync: HOT_COLLAB (TS) === TIER_EAGER.HOT_COLLAB (JS)', () => {
  const ts = readFileSync(TOOL_PLANE_TS, 'utf8');
  const js = readFileSync(ORACLE_JS, 'utf8');
  const tsSet = extractArray(ts, /const HOT_COLLAB:/);
  const jsSet = extractArray(js, /HOT_COLLAB:\s*Object\.freeze\(/);
  assert.deepEqual([...tsSet].sort(), [...jsSet].sort(),
    'HOT_COLLAB drift between toolPlane.ts and oracle-tools.js');
});

test('toolplane-mirror-sync: SPECIALIST_EAGER (TS) === KIND_EAGER.SPECIALIST (JS)', () => {
  const ts = readFileSync(TOOL_PLANE_TS, 'utf8');
  const js = readFileSync(ORACLE_JS, 'utf8');
  const tsSet = extractArray(ts, /const SPECIALIST_EAGER:/);
  const jsSet = extractArray(js, /SPECIALIST:\s*Object\.freeze\(/);
  assert.deepEqual([...tsSet].sort(), [...jsSet].sort(),
    'SPECIALIST_EAGER drift between toolPlane.ts and oracle-tools.js');
});

test('toolplane-mirror-sync: ORACLE_EAGER (TS) === KIND_EAGER.ORACLE (JS)', () => {
  const ts = readFileSync(TOOL_PLANE_TS, 'utf8');
  const js = readFileSync(ORACLE_JS, 'utf8');
  const tsSet = extractArray(ts, /const ORACLE_EAGER:/);
  const jsSet = extractArray(js, /ORACLE:\s*Object\.freeze\(/);
  assert.deepEqual([...tsSet].sort(), [...jsSet].sort(),
    'ORACLE_EAGER drift between toolPlane.ts and oracle-tools.js');
});

// ── Guardrail (2026-06-01): every eager name MUST exist in the live registry ──
// The four set-equality tests above only compare the two MIRRORS (toolPlane.ts ↔ oracle-tools.js)
// to EACH OTHER — structurally blind to a name wrong in BOTH. That is exactly how the
// request_approval→approval_request rename hid: the registry moved, neither mirror did, and
// eagerToolNames() (which intersects against the live registry) silently dropped the approval tool
// from every agent's eager set. This test closes the blind spot by checking each eager name against
// the actual MCP registry + the worker built-ins.
// See docs/incidents/agents-training/INCIDENT-2026-06-01-eager-set-mirror-blindspot.md.
const MCP_INDEX = resolve(__dirname, '../../mcp-agent-server/src/index.ts');
const WORKER_BUILTINS = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'Bash', 'BashOutput', 'KillShell',
  'TaskCreate', 'TaskUpdate', 'Agent', 'tool_search', 'web_search', 'web_fetch', 'app_serve',
]);

test('toolplane-registry-guard: every eager name exists in the MCP registry or worker built-ins', () => {
  const ts = readFileSync(TOOL_PLANE_TS, 'utf8');
  const index = readFileSync(MCP_INDEX, 'utf8');
  const eager = new Set([
    ...extractArray(ts, /const ALWAYS_EAGER:/),
    ...extractArray(ts, /const HOT_COLLAB:/),
    ...extractArray(ts, /const SPECIALIST_EAGER:/),
    ...extractArray(ts, /const ORACLE_EAGER:/),
  ]);
  for (const name of eager) {
    const registered = WORKER_BUILTINS.has(name) || index.includes(`name: '${name}'`);
    assert.ok(registered,
      `eager tool '${name}' is NOT registered in mcp-agent-server/src/index.ts nor a worker built-in — ` +
      'eagerToolNames() will silently drop it from every agent (the request_approval→approval_request drift class).');
  }
});
