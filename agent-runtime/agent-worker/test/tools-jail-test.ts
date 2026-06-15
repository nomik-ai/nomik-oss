#!/usr/bin/env tsx
// SECURITY-SWEEP — filesystem jail tests.
//
// The file tools (Read/Write/Edit/MultiEdit/Glob/Grep) used to resolve ARBITRARY absolute paths.
// resolveJailedPath() contains every target to the agent workspace root. These tests assert the
// three escape vectors are refused: an absolute system path (/proc, /etc), a `..` traversal that
// climbs above the root, and a symlink whose target is OUTSIDE the root. They also assert that
// legitimate in-workspace paths (absolute + relative) still resolve, and that the actual tools
// (Read/Write) surface the jail rejection as a tool error rather than touching the file.
//
// Usage: tsx --test test/tools-jail-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, symlink, mkdir, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveJailedPath, JailEscapeError } from '../src/tools/jail';
import { ReadTool } from '../src/tools/Read';
import { WriteTool } from '../src/tools/Write';
import type { ToolCtx } from '@nomik/agent-engine';

function ctxFor(cwd: string): ToolCtx {
  return { agentId: 'a', threadId: 't', workspaceId: 'w', toolUseId: 'tu', cwd, memDir: join(cwd, '.mem') };
}

/** A workspace root + an OUTSIDE sibling dir (both under a common temp parent) — mirrors the real
 *  shape: `/workspace` is the jail, the secret token lives at `/run/agent/...` outside it. */
async function withWorkspace(fn: (ws: string, outside: string) => Promise<void>) {
  const parent = await mkdtemp(join(tmpdir(), 'jail-test-'));
  const ws = join(parent, 'workspace');
  const outside = join(parent, 'outside');
  await mkdir(ws, { recursive: true });
  await mkdir(outside, { recursive: true });
  try {
    // Compare against the realpath of the root (macOS /var → /private/var, etc.).
    await fn(await realpath(ws), outside);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

// ── the three escape vectors REJECTED ────────────────────────────────────────────────

test('jail REJECTS an absolute system path (/proc, /etc) outside the workspace', async () => {
  await withWorkspace(async (ws) => {
    await assert.rejects(() => resolveJailedPath('/proc/self/environ', ws), JailEscapeError);
    await assert.rejects(() => resolveJailedPath('/etc/passwd', ws), JailEscapeError);
    await assert.rejects(() => resolveJailedPath('/run/agent/api-token', ws), JailEscapeError);
  });
});

test('jail REJECTS a `..` traversal that climbs above the root', async () => {
  await withWorkspace(async (ws) => {
    await assert.rejects(() => resolveJailedPath('../outside/secret', ws), JailEscapeError);
    await assert.rejects(() => resolveJailedPath('../../etc/passwd', ws), JailEscapeError);
    // Deep dance that nets out above the root.
    await assert.rejects(() => resolveJailedPath('a/b/../../../outside', ws), JailEscapeError);
  });
});

test('jail REJECTS a symlink whose target is OUTSIDE the root (followed, then checked)', async () => {
  await withWorkspace(async (ws, outside) => {
    const secret = join(outside, 'secret.txt');
    await writeFile(secret, 'TOP-SECRET', 'utf8');
    // A symlink INSIDE the workspace pointing OUT.
    const link = join(ws, 'escape-link');
    await symlink(secret, link);
    await assert.rejects(() => resolveJailedPath('escape-link', ws), JailEscapeError);
    await assert.rejects(() => resolveJailedPath(link, ws), JailEscapeError);
  });
});

test('jail REJECTS a write THROUGH a symlinked directory that points outside', async () => {
  await withWorkspace(async (ws, outside) => {
    // dir-link/ -> outside/. A not-yet-existing file under it must still be refused (the realpath of
    // the existing prefix — the symlink dir — lands outside).
    const dirLink = join(ws, 'dir-link');
    await symlink(outside, dirLink);
    await assert.rejects(() => resolveJailedPath('dir-link/new-file.txt', ws), JailEscapeError);
  });
});

// ── legitimate in-workspace paths PASS ─────────────────────────────────────────────────

test('jail ALLOWS a relative path inside the workspace', async () => {
  await withWorkspace(async (ws) => {
    const resolved = await resolveJailedPath('sub/file.txt', ws);
    assert.equal(resolved, join(ws, 'sub', 'file.txt'));
  });
});

test('jail ALLOWS an absolute path inside the workspace', async () => {
  await withWorkspace(async (ws) => {
    const target = join(ws, 'a', 'b.txt');
    assert.equal(await resolveJailedPath(target, ws), target);
  });
});

test('jail ALLOWS the workspace root itself', async () => {
  await withWorkspace(async (ws) => {
    assert.equal(await resolveJailedPath('.', ws), ws);
  });
});

test('jail rejects an empty path', async () => {
  await withWorkspace(async (ws) => {
    await assert.rejects(() => resolveJailedPath('', ws), JailEscapeError);
  });
});

// ── the real tools surface the rejection (and do NOT touch the file) ────────────────────

test('Read: an absolute system path returns a jail error, never the file contents', async () => {
  await withWorkspace(async (ws) => {
    const result = await ReadTool.execute({ file_path: '/etc/hosts' }, ctxFor(ws));
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /escapes the workspace|outside the agent workspace/);
  });
});

test('Read: a `..` escape returns a jail error', async () => {
  await withWorkspace(async (ws, outside) => {
    await writeFile(join(outside, 'leak.txt'), 'data', 'utf8');
    const result = await ReadTool.execute({ file_path: '../outside/leak.txt' }, ctxFor(ws));
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /escapes the workspace/);
  });
});

test('Write: a `..` escape is refused and the out-of-root file is NOT created', async () => {
  await withWorkspace(async (ws, outside) => {
    const target = join(outside, 'planted.txt');
    const result = await WriteTool.execute({ file_path: '../outside/planted.txt', content: 'x' }, ctxFor(ws));
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /escapes the workspace/);
    // Prove containment: nothing was written outside the jail.
    await assert.rejects(() => readFile(target, 'utf8'));
  });
});

test('Write+Read round-trip INSIDE the workspace still works', async () => {
  await withWorkspace(async (ws) => {
    const w = await WriteTool.execute({ file_path: 'notes/todo.txt', content: 'hello jail' }, ctxFor(ws));
    assert.equal(w.isError, undefined);
    const r = await ReadTool.execute({ file_path: 'notes/todo.txt' }, ctxFor(ws));
    assert.equal(r.isError, undefined);
    assert.match(JSON.stringify(r.content), /hello jail/);
  });
});
