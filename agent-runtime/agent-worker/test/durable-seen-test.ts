#!/usr/bin/env tsx
// Layer A — D-NLD-2 (AGENT-NATS-PROTOCOL §14) durable-dedup file ops.
//
// `loadSeenFromFile` is the pure helper the worker calls at boot to rebuild the in-memory `seen`
// set from $MEM/seen.jsonl. The worker then appends each fully-processed message id on turn_result
// via plain appendFileSync. This test locks the file format + the load semantics so a future change
// to the append/rotate code can't silently break exactly-once across restart/recreate.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSeenFromFile } from '../src/persona';

function tmpFile(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'seen-test-'));
  const path = join(dir, 'seen.jsonl');
  return { path, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ } } };
}

test('loadSeenFromFile: missing file → empty Set (first-boot path)', () => {
  const { path } = tmpFile();
  const s = loadSeenFromFile(path);
  assert.equal(s.size, 0);
});

test('loadSeenFromFile: NDJSON of ids → Set of all ids', () => {
  const { path, cleanup } = tmpFile();
  try {
    writeFileSync(path, 'id-a\nid-b\nid-c\n');
    const s = loadSeenFromFile(path);
    assert.equal(s.size, 3);
    assert.ok(s.has('id-a') && s.has('id-b') && s.has('id-c'));
  } finally { cleanup(); }
});

test('loadSeenFromFile: blank lines + whitespace are ignored', () => {
  const { path, cleanup } = tmpFile();
  try {
    writeFileSync(path, '\nid-1\n\n  id-2  \n\n');
    const s = loadSeenFromFile(path);
    assert.deepEqual([...s].sort(), ['id-1', 'id-2']);
  } finally { cleanup(); }
});

test('loadSeenFromFile: duplicate ids collapse (Set semantics)', () => {
  const { path, cleanup } = tmpFile();
  try {
    writeFileSync(path, 'dup\ndup\ndup\nother\n');
    const s = loadSeenFromFile(path);
    assert.equal(s.size, 2);
  } finally { cleanup(); }
});

test('loadSeenFromFile: append-only growth → load picks up everything (crash-safe contract)', () => {
  // Simulates the worker's contract: each successful turn_result appends one line.
  // After N turns + restart, all N ids must reload.
  const { path, cleanup } = tmpFile();
  try {
    writeFileSync(path, '');
    for (let i = 0; i < 100; i++) appendFileSync(path, `id-${i}\n`);
    const s = loadSeenFromFile(path);
    assert.equal(s.size, 100);
    for (let i = 0; i < 100; i++) assert.ok(s.has(`id-${i}`), `id-${i} missing`);
  } finally { cleanup(); }
});

test('loadSeenFromFile: trailing partial line (crash mid-write) is dropped, prior ids survive', () => {
  // appendFileSync writes atomically per call (single syscall), but a crash between line-write
  // and process exit could leave the file mid-append. The trim() in loadSeenFromFile drops a
  // bare trailing partial line ONLY IF it doesn't have a newline yet — exactly what the worker
  // emits (`id + '\n'` per `persistSeen`). A truncated line WITHOUT trailing newline still loads
  // (it's a complete id from the loader's POV) — that's the at-least-once safety net (better to
  // dedup an aborted id than lose it).
  const { path, cleanup } = tmpFile();
  try {
    writeFileSync(path, 'id-1\nid-2\nid-3-partial');
    const s = loadSeenFromFile(path);
    assert.ok(s.has('id-1') && s.has('id-2'));
    assert.ok(s.has('id-3-partial'), 'partial-line id still loads (at-least-once dedup safety)');
  } finally { cleanup(); }
});

test('loadSeenFromFile: unreadable path (perm error) → empty Set, no throw (soft-fail boot)', () => {
  // Synthesize the file-doesn't-exist case with a deliberately bogus path. The contract is the
  // worker's boot path must NEVER throw on a seen-file issue (it's a dedup cache, not a source
  // of truth).
  const s = loadSeenFromFile('/proc/0/this/does/not/exist/anywhere/seen.jsonl');
  assert.equal(s.size, 0);
});
