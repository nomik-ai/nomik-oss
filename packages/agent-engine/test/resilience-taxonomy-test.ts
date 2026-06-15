#!/usr/bin/env tsx
// Layer A — failure taxonomy (D-HEAL-6). Pure classifier; no API calls. Locks the per-class routing
// that P2 retry/backoff + circuit breaker depend on (wrong class = wrong recovery = a bug).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, isOverload } from '../src/resilience/classifyFailure';

const err = (message: string, extra: Record<string, unknown> = {}) => ({ message, ...extra });

test('429 rate-limit → transient + retryable', () => {
  const c = classifyFailure(err('429 Too Many Requests: rate limit exceeded', { status: 429 }));
  assert.equal(c.class, 'transient');
  assert.equal(c.retryable, true);
});

test('429 with quota/billing body → TERMINAL (do not retry)', () => {
  const c = classifyFailure(err('429: Your credit balance is too low to access the API', { status: 429 }));
  assert.equal(c.class, 'terminal');
  assert.equal(c.retryable, false);
});

test('529 overloaded → transient + flagged as overload', () => {
  const c = classifyFailure(err('overloaded_error: the service is temporarily overloaded', { status: 529 }));
  assert.equal(c.class, 'transient');
  assert.equal(isOverload(c), true);
});

test('503 / 500 / 502 / 504 → transient overload', () => {
  for (const s of [500, 502, 503, 504]) {
    const c = classifyFailure(err(`${s} server error`, { status: s }));
    assert.equal(c.class, 'transient', `status ${s}`);
    assert.equal(isOverload(c), true, `status ${s}`);
  }
});

test('401 / 403 / bad key → terminal', () => {
  assert.equal(classifyFailure(err('401 unauthorized', { status: 401 })).class, 'terminal');
  assert.equal(classifyFailure(err('invalid x-api-key', { status: 403 })).class, 'terminal');
  assert.equal(classifyFailure(err('authentication_error: invalid api key')).class, 'terminal');
});

test('400 invalid_request + the tool_use pairing error → malformed_request (never blind-retry)', () => {
  const c = classifyFailure(err('400 {"type":"invalid_request_error","message":"messages.20: tool_use ids were found without tool_result blocks"}', { status: 400 }));
  assert.equal(c.class, 'malformed_request');
  assert.equal(c.retryable, false);
});

// malformed RESPONSE — provider streamed unparseable output; a client-side JSON.parse threw with NO
// HTTP status (the 2026-06-05 incident: DeepSeek Anthropic-compat → finalMessage() parse failure that
// killed the turn and silently lost the reply). Must be RETRYABLE so the engine re-issues the clean turn.
test('streamed unparseable tool-call JSON (no status) → malformed_response + retryable', () => {
  const c = classifyFailure(err(`Expected ',' or '}' after property value in JSON at position 253 (line 1 column 254)`));
  assert.equal(c.class, 'malformed_response');
  assert.equal(c.retryable, true);
});

test('other V8 JSON.parse shapes (no status) → malformed_response', () => {
  for (const m of [
    'Unexpected token o in JSON at position 1',
    'Unexpected end of JSON input',
    `Unterminated string in JSON at position 4096`,
    `"{...}" is not valid JSON`,
  ]) {
    assert.equal(classifyFailure(err(m)).class, 'malformed_response', m);
  }
});

test('a 400 whose body mentions JSON stays malformed_request (ordering: status check runs first)', () => {
  // A real 400 is claimed by the malformed_request arm ABOVE the response-parse arm, so it is never
  // mis-routed to a blind retry — the response-parse arm only sees errors that fell through all
  // status-based checks.
  const c = classifyFailure(err('400 invalid_request_error: payload is not valid JSON', { status: 400 }));
  assert.equal(c.class, 'malformed_request');
  assert.equal(c.retryable, false);
});

test('parse error whose position looks like an HTTP status (e.g. 453) still → malformed_response', () => {
  // statusOf() scrapes any 4xx/5xx digit from the message, so a forged "status" must NOT block the
  // pattern match — otherwise the real incident shape (a position/column number) would misclassify.
  const c = classifyFailure(err(`Expected ',' or '}' after property value in JSON at position 453`));
  assert.equal(c.class, 'malformed_response');
  assert.equal(c.retryable, true);
});

test('context overflow → context_overflow (force compaction, not retry-as-is)', () => {
  const c = classifyFailure(err('prompt is too long: 250000 tokens > 200000 maximum'));
  assert.equal(c.class, 'context_overflow');
  assert.equal(c.retryable, false);
});

test('network blips → transient', () => {
  assert.equal(classifyFailure(err('socket hang up')).class, 'transient');
  assert.equal(classifyFailure(err('request to https://api failed, reason: ETIMEDOUT')).class, 'transient');
  assert.equal(classifyFailure(err('fetch failed')).class, 'transient');
});

test('unknown error → unknown, not retried', () => {
  const c = classifyFailure(err('some unexpected boom'));
  assert.equal(c.class, 'unknown');
  assert.equal(c.retryable, false);
});

test('Retry-After header (seconds) parsed to ms floor', () => {
  const headers = new Map<string, string>([['retry-after', '12']]);
  const c = classifyFailure({ message: '429 rate limit', status: 429, headers: { get: (k: string) => headers.get(k) ?? null } });
  assert.equal(c.retryAfterMs, 12000);
});

test('classifier reads SDK .status when message lacks a code', () => {
  const c = classifyFailure({ message: 'Too Many Requests', status: 429 });
  assert.equal(c.class, 'transient');
});
