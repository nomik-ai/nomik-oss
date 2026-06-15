// Sentry beforeSend / beforeBreadcrumb redaction — guards against prompt-key leaks.
// The 4 secret classes are load-bearing (per SENTRY-INTEGRATION.md §5):
//   • sk-ant-*       Anthropic API keys
//   • sk-*           OpenAI-style API keys
//   • vault://*      Internal vault references
//   • Bearer <tok>   Generic HTTP auth tokens
// Plus key-name redaction: any object key matching /key|token|secret|auth|credential|password|cookie|nats_creds/i
// has its value redacted regardless of content (defense against future formats).

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { ErrorEvent, Breadcrumb } from '@sentry/node';
import { scrubEvent, scrubBreadcrumb } from '../src/instrument';

function ev(over: Partial<ErrorEvent> = {}): ErrorEvent {
  return { type: undefined, message: '', ...over } as ErrorEvent;
}

test('scrubEvent redacts sk-ant- in message + exception value', () => {
  const out = scrubEvent(ev({
    message: 'failed with key sk-ant-abc123_secret-FOO',
    exception: { values: [{ type: 'Error', value: 'request to https://api.anthropic.com failed: sk-ant-XYZ789' }] },
  }));
  assert.ok(!out.message!.includes('sk-ant-'), 'message still contains sk-ant');
  assert.match(out.message!, /\[REDACTED\]/);
  assert.ok(!out.exception!.values![0].value!.includes('sk-ant-XYZ789'), 'exception still contains sk-ant');
});

test('scrubEvent redacts sk-* OpenAI-style keys', () => {
  const out = scrubEvent(ev({
    exception: { values: [{ type: 'Error', value: 'auth: sk-proj-1234567890abcdef1234567890abcdef' }] },
  }));
  assert.ok(!out.exception!.values![0].value!.includes('sk-proj'), 'OpenAI key not redacted');
});

test('scrubEvent redacts vault:// markers', () => {
  const out = scrubEvent(ev({
    message: 'resolving vault://workspaces/abc-123/keys/anthropic failed',
  }));
  assert.ok(!out.message!.includes('vault://'), 'vault:// not redacted');
});

test('scrubEvent redacts Bearer tokens', () => {
  const out = scrubEvent(ev({
    message: 'Authorization: Bearer eyJhbGci.OiJSUzI1NiIs.payload-here',
  }));
  assert.ok(!/Bearer\s+ey/.test(out.message!), 'Bearer token not redacted');
});

test('scrubEvent walks breadcrumb data + redacts secret-keyed values', () => {
  const out = scrubEvent(ev({
    breadcrumbs: [
      { category: 'http', message: 'POST /v1/agents', data: {
        request: { authorization: 'Bearer plain-token-value', body: 'sk-ant-leaks-here' },
        anthropic_api_key: 'sk-ant-still-leaks',
        nats_creds: '-----BEGIN NKEY SEED-----\nfake\n-----END-----',
        cookie: 'session=abc.def.ghi',
        innocent: 'hello world',
      } },
    ],
  }));
  const data = out.breadcrumbs![0].data!;
  assert.equal(data.anthropic_api_key, '[REDACTED]', 'anthropic_api_key key not redacted by name');
  assert.equal(data.nats_creds, '[REDACTED]', 'nats_creds not redacted by name');
  assert.equal(data.cookie, '[REDACTED]', 'cookie not redacted by name');
  assert.equal(data.innocent, 'hello world', 'innocent value over-redacted');
  // request.body still contains sk-ant- which should have been pattern-scrubbed (not key-scrubbed)
  const req = data.request as Record<string, unknown>;
  assert.ok(!String(req.body).includes('sk-ant-leaks-here'), 'nested string sk-ant not redacted');
  assert.ok(!String(req.authorization).includes('Bearer plain-token'), 'nested Bearer not redacted');
});

test('scrubBreadcrumb redacts message + data', () => {
  const b: Breadcrumb = {
    category: 'worker.log',
    message: 'auth_failed with Bearer xyz.abc.def',
    data: { token: 'secret-xyz', other: 'safe' },
  };
  const out = scrubBreadcrumb(b);
  assert.ok(!/Bearer\s+xyz/.test(out.message!), 'breadcrumb message not scrubbed');
  assert.equal((out.data as Record<string, unknown>).token, '[REDACTED]');
  assert.equal((out.data as Record<string, unknown>).other, 'safe');
});

test('scrubEvent leaves clean events untouched (no false positives)', () => {
  const out = scrubEvent(ev({
    message: 'thread.id=abc-123 turn took 4500ms model=claude-sonnet-4-6',
    exception: { values: [{ type: 'Error', value: 'turn budget exceeded after 100 iterations' }] },
  }));
  assert.equal(out.message, 'thread.id=abc-123 turn took 4500ms model=claude-sonnet-4-6');
  assert.equal(out.exception!.values![0].value, 'turn budget exceeded after 100 iterations');
});

test('scrubEvent handles nested arrays + null/undefined gracefully', () => {
  const out = scrubEvent(ev({
    extra: {
      list: [
        'sk-ant-aaaa',
        { nested: 'Bearer beep.boop.bap', safe: 42 },
        null,
        undefined,
      ],
    } as Record<string, unknown>,
  }));
  const list = out.extra!.list as unknown[];
  assert.ok(!String(list[0]).includes('sk-ant-'));
  assert.ok(!/Bearer\s+beep/.test(String((list[1] as Record<string, unknown>).nested)));
  assert.equal((list[1] as Record<string, unknown>).safe, 42);
  assert.equal(list[2], null);
});
