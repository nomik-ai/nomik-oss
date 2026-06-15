#!/usr/bin/env tsx
// Unit test for the outbound em-dash sanitizer (../../shared/messageStyle).
// Operators repeatedly flagged agents emitting the AI-tell em-dash (" — ") in chat despite the
// persona forbidding it. stripEmDashes is the deterministic backstop applied to every agent-authored
// channel message: it must KILL em-dashes in prose while leaving code, numeric ranges, and hyphens
// untouched (mangling either would be worse than the tell).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripEmDashes } from '../../shared/messageStyle';

test('stripEmDashes: spaced em-dash → comma (the classic tell)', () => {
  assert.equal(stripEmDashes('Done — tests green.'), 'Done, tests green.');
  assert.equal(stripEmDashes("This isn't just fast — it's correct."), "This isn't just fast, it's correct.");
});

test('stripEmDashes: tight em-dash → comma + space', () => {
  assert.equal(stripEmDashes('Yes—absolutely'), 'Yes, absolutely');
});

test('stripEmDashes: paired em-dashes (parenthetical) → commas, stays grammatical', () => {
  assert.equal(
    stripEmDashes('the spec — already reviewed — is ready'),
    'the spec, already reviewed, is ready',
  );
});

test('stripEmDashes: horizontal bar (U+2015) also → comma', () => {
  assert.equal(stripEmDashes('Shipped ― finally'), 'Shipped, finally');
});

test('stripEmDashes: spaced en-dash (connector) → comma', () => {
  assert.equal(stripEmDashes('fast – cheap'), 'fast, cheap');
});

test('stripEmDashes: tight en-dash is a RANGE — left verbatim', () => {
  for (const t of ['Q1–Q4', '3–5 days', '2024–2025 plan', 'New York–London']) {
    assert.equal(stripEmDashes(t), t, `range must survive: ${JSON.stringify(t)}`);
  }
});

test('stripEmDashes: hyphens are never touched', () => {
  for (const t of ['well-known', 'costs $3-5', 'run --yes -- now', 'state-of-the-art']) {
    assert.equal(stripEmDashes(t), t, `hyphen must survive: ${JSON.stringify(t)}`);
  }
});

test('stripEmDashes: dash-free text returns unchanged (fast path)', () => {
  const t = 'On it. Drafting the ingest spec, ~5 min.';
  assert.equal(stripEmDashes(t), t);
});

test('stripEmDashes: empty / nullish are safe', () => {
  assert.equal(stripEmDashes(''), '');
  // @ts-expect-error — guard against an accidental undefined at the call site
  assert.equal(stripEmDashes(undefined), undefined);
});

test('stripEmDashes: fenced code block is sacred (em-dash inside survives)', () => {
  const t = 'Before.\n```ts\nconst gap = end — start; // an em-dash in code\n```\nAfter — done.';
  const got = stripEmDashes(t);
  assert.ok(got.includes('const gap = end — start;'), 'code body must keep its em-dash');
  assert.ok(got.endsWith('After, done.'), 'prose after the fence is still sanitized');
});

test('stripEmDashes: ```card / ```status JSON (a fenced block) is untouched', () => {
  const t = '```card\n{"title": "API ready — v2", "body": "x"}\n```';
  assert.equal(stripEmDashes(t), t, 'card JSON must not be rewritten');
});

test('stripEmDashes: inline code span is sacred', () => {
  assert.equal(
    stripEmDashes('use `a — b` literally — got it'),
    'use `a — b` literally, got it',
  );
});

test('stripEmDashes: a comma we create next to an existing one collapses', () => {
  assert.equal(stripEmDashes('Done, — shipping now'), 'Done, shipping now');
});

test('stripEmDashes: trailing space before a newline is tidied', () => {
  assert.equal(stripEmDashes('foo —\nbar'), 'foo,\nbar');
});

test('stripEmDashes: a dash OPENING the message is dropped, not comma-ed', () => {
  assert.equal(stripEmDashes('— Note: deploy at 5pm'), 'Note: deploy at 5pm');
});

test('stripEmDashes: a dash opening a LINE (em-dash bullets) is dropped', () => {
  assert.equal(stripEmDashes('Items:\n— one\n— two'), 'Items:\none\ntwo');
});

test('stripEmDashes: mentions / links around an em-dash are preserved', () => {
  assert.equal(stripEmDashes('ping @alice — done'), 'ping @alice, done');
  assert.equal(
    stripEmDashes('See [the spec](/p/spec.md) — reviewed'),
    'See [the spec](/p/spec.md), reviewed',
  );
});
