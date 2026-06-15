#!/usr/bin/env tsx
// Layer A — sessionStore staleness guards. The core anti-pollution fix: a resume is discarded
// when the tool surface changed (so the model never inherits reasoning about a different tool
// set, including its own past "those tools aren't available" conclusions).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveSession, loadSession, toolsetHash, FORMAT_VERSION } from '../src/engines/sessionStore';

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'sessionstore-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
const KEY = (memDir: string, engine = 'claude') => ({ memDir, threadId: 'thread.global', engine });
const TOOLS = ['Read', 'Write', 'send_message', 'agent_list'];

test('toolsetHash: order-independent + stable', () => {
  assert.equal(toolsetHash(['b', 'a', 'c']), toolsetHash(['c', 'b', 'a']));
  assert.notEqual(toolsetHash(['a', 'b']), toolsetHash(['a', 'b', 'c']));
});

test('save → load round-trips when toolset is unchanged', async () => {
  await withTempDir(async (dir) => {
    const msgs = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }];
    await saveSession(KEY(dir), TOOLS, msgs);
    const out = await loadSession(KEY(dir), TOOLS);
    assert.deepEqual(out, msgs);
  });
});

test('DISCARD when the tool surface changed (the anti-pollution guard)', async () => {
  await withTempDir(async (dir) => {
    await saveSession(KEY(dir), TOOLS, [{ role: 'user', content: 'hi' }]);
    let reason = '';
    const out = await loadSession(KEY(dir), [...TOOLS, 'NEW_TOOL'], { onDiscard: (r) => { reason = r; } });
    assert.equal(out, undefined);
    assert.match(reason, /tool surface changed/);
  });
});

test('DISCARD when a tool was REMOVED too (fingerprint differs either way)', async () => {
  await withTempDir(async (dir) => {
    await saveSession(KEY(dir), TOOLS, [{ role: 'user', content: 'hi' }]);
    const out = await loadSession(KEY(dir), ['Read', 'Write'], {});
    assert.equal(out, undefined);
  });
});

test('DISCARD when the engine differs (claude history must not feed codex)', async () => {
  await withTempDir(async (dir) => {
    await saveSession(KEY(dir, 'claude'), TOOLS, [{ role: 'user', content: 'hi' }]);
    let reason = '';
    const out = await loadSession(KEY(dir, 'codex'), TOOLS, { onDiscard: (r) => { reason = r; } });
    assert.equal(out, undefined);
    // codex looks for its own file → "no prior session" (returns undefined silently, no onDiscard)
    // OR engine-mismatch if the same path. Either way: no cross-engine resume.
    assert.equal(out, undefined);
  });
});

test('DISCARD when too old (age guard)', async () => {
  await withTempDir(async (dir) => {
    await saveSession(KEY(dir), TOOLS, [{ role: 'user', content: 'hi' }]);
    let reason = '';
    const out = await loadSession(KEY(dir), TOOLS, { maxAgeMs: -1, onDiscard: (r) => { reason = r; } }); // everything is "too old"
    assert.equal(out, undefined);
    assert.match(reason, /stale/);
  });
});

test('DISCARD when format version mismatches', async () => {
  await withTempDir(async (dir) => {
    // Hand-write an envelope with a wrong version.
    const safe = 'thread.global'.replace(/[^A-Za-z0-9_.-]/g, '_');
    const path = join(dir, 'sessions', `${safe}.claude.session.json`);
    await mkdir(join(dir, 'sessions'), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 999, engine: 'claude', toolsetHash: toolsetHash(TOOLS), savedAt: Date.now(), messages: [{ role: 'user', content: 'x' }] }));
    let reason = '';
    const out = await loadSession(KEY(dir), TOOLS, { onDiscard: (r) => { reason = r; } });
    assert.equal(out, undefined);
    assert.match(reason, /format v999/);
  });
});

test('no prior session → undefined (fresh, not an error)', async () => {
  await withTempDir(async (dir) => {
    const out = await loadSession(KEY(dir), TOOLS);
    assert.equal(out, undefined);
  });
});

test('corrupt JSON → discarded, not thrown', async () => {
  await withTempDir(async (dir) => {
    const safe = 'thread.global'.replace(/[^A-Za-z0-9_.-]/g, '_');
    const path = join(dir, 'sessions', `${safe}.claude.session.json`);
    await mkdir(join(dir, 'sessions'), { recursive: true });
    await writeFile(path, '{ not valid json');
    let reason = '';
    const out = await loadSession(KEY(dir), TOOLS, { onDiscard: (r) => { reason = r; } });
    assert.equal(out, undefined);
    assert.match(reason, /corrupt JSON/);
  });
});

test('trimTrailingOrphan hook is applied to the loaded messages', async () => {
  await withTempDir(async (dir) => {
    const msgs = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'orphan', content: 'c' }];
    await saveSession(KEY(dir), TOOLS, msgs);
    const out = await loadSession<{ role: string }>(KEY(dir), TOOLS, {
      trimTrailingOrphan: (m) => m.filter((x) => (x as { role: string }).role !== 'orphan'),
    });
    assert.equal(out?.length, 2);
    assert.equal(out?.every((m) => m.role !== 'orphan'), true);
  });
});

test('engine + threadId are encoded in the filename (claude/codex never collide)', async () => {
  await withTempDir(async (dir) => {
    await saveSession(KEY(dir, 'claude'), TOOLS, [{ role: 'user', content: 'C' }]);
    await saveSession(KEY(dir, 'codex'), TOOLS, [{ role: 'user', content: 'X' }]);
    const c = await loadSession(KEY(dir, 'claude'), TOOLS);
    const x = await loadSession(KEY(dir, 'codex'), TOOLS);
    assert.equal((c as { content: string }[])[0].content, 'C');
    assert.equal((x as { content: string }[])[0].content, 'X');
  });
});

test('FORMAT_VERSION is exported (locked for cross-version discard)', () => {
  assert.equal(typeof FORMAT_VERSION, 'number');
});
