// 🟦 TEST — TOOL-ECONOMICS Phase 3.5+ — detectProvider() + header helpers.
//
// Covers the operator-driven rule: 1 engine can ride many providers; the engine
// must derive the canonical provider name from the *operative baseURL* per call,
// not from its module name. Catches drift if someone hardcodes 'anthropic' in a
// new engine path.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  detectProvider,
  extractProviderRequestId,
  extractRateLimitHeaders,
  detectRegionFromHeaders,
  normalizeHeaders,
} from '../src/engines/providers';

test('detectProvider — canonical hostnames map correctly', () => {
  assert.equal(detectProvider('https://api.anthropic.com'), 'anthropic');
  assert.equal(detectProvider('https://api.openai.com/v1'), 'openai');
  assert.equal(detectProvider('https://generativelanguage.googleapis.com'), 'google');
  assert.equal(detectProvider('https://us-central1-aiplatform.googleapis.com'), 'google-vertex');
  assert.equal(detectProvider('https://api.deepseek.com/anthropic'), 'deepseek');
  assert.equal(detectProvider('https://api.deepseek.com/v1'), 'deepseek'); // OpenAI-format same host
  assert.equal(detectProvider('https://openrouter.ai/api/v1'), 'openrouter');
  assert.equal(detectProvider('https://api.together.xyz/v1'), 'together');
  assert.equal(detectProvider('https://api.together.ai/v1'), 'together');
  assert.equal(detectProvider('https://api.groq.com/openai/v1'), 'groq');
  assert.equal(detectProvider('https://api.mistral.ai/v1'), 'mistral');
  assert.equal(detectProvider('https://api.fireworks.ai/inference/v1'), 'fireworks');
  assert.equal(detectProvider('https://api.perplexity.ai'), 'perplexity');
});

test('detectProvider — Azure OpenAI variants', () => {
  assert.equal(detectProvider('https://my-org.openai.azure.com'), 'azure-openai');
  assert.equal(detectProvider('https://my-org.cognitiveservices.azure.com'), 'azure-openai');
});

test('detectProvider — self-hosted / local / cluster URLs', () => {
  assert.equal(detectProvider('http://localhost:11434/v1'), 'self-hosted'); // Ollama
  assert.equal(detectProvider('http://127.0.0.1:8000/v1'), 'self-hosted');  // vLLM
  assert.equal(detectProvider('http://host.docker.internal:1234/v1'), 'self-hosted');
  assert.equal(detectProvider('http://llm:8000/v1'), 'self-hosted');         // k8s service short name
  assert.equal(detectProvider('http://llm.default.svc.cluster.local/v1'), 'self-hosted');
  assert.equal(detectProvider('http://my-llm.internal/v1'), 'self-hosted');
});

test('detectProvider — null / malformed / unknown', () => {
  assert.equal(detectProvider(undefined), 'other');
  assert.equal(detectProvider(null), 'other');
  assert.equal(detectProvider(''), 'other');
  assert.equal(detectProvider('not-a-url'), 'other');
  assert.equal(detectProvider('https://some-random-host.example.com'), 'other');
});

test('extractProviderRequestId — picks the right header per provider', () => {
  assert.equal(extractProviderRequestId({ 'request-id': 'req_a1' }), 'req_a1');           // Anthropic
  assert.equal(extractProviderRequestId({ 'x-request-id': 'req_o1' }), 'req_o1');         // OpenAI
  assert.equal(extractProviderRequestId({ 'x-goog-request-id': 'req_g1' }), 'req_g1');    // Google
  assert.equal(extractProviderRequestId({ 'cf-ray': '7d8f3a-IAD' }), '7d8f3a-IAD');       // Cloudflare fallback
  assert.equal(extractProviderRequestId({}), undefined);
});

test('extractRateLimitHeaders — Anthropic + OpenAI formats parse', () => {
  // Anthropic: integer seconds + integer counts.
  const anth = extractRateLimitHeaders({
    'anthropic-ratelimit-requests-remaining': '4000',
    'anthropic-ratelimit-tokens-remaining': '60000',
    'anthropic-ratelimit-requests-reset': '60',
    'anthropic-ratelimit-tokens-reset': '120',
  });
  assert.equal(anth.requestsRemaining, 4000);
  assert.equal(anth.tokensRemaining, 60000);
  assert.equal(anth.requestsResetAfterSec, 60);
  assert.equal(anth.tokensResetAfterSec, 120);

  // OpenAI: duration string format "6m0s".
  const oai = extractRateLimitHeaders({
    'x-ratelimit-remaining-requests': '99',
    'x-ratelimit-remaining-tokens': '12500',
    'x-ratelimit-reset-requests': '6m0s',
    'x-ratelimit-reset-tokens': '1s',
  });
  assert.equal(oai.requestsRemaining, 99);
  assert.equal(oai.tokensRemaining, 12500);
  assert.equal(oai.requestsResetAfterSec, 360);
  assert.equal(oai.tokensResetAfterSec, 1);
});

test('detectRegionFromHeaders — common header families', () => {
  assert.equal(detectRegionFromHeaders({ 'x-amz-region': 'us-east-1' }), 'us-east-1');
  assert.equal(detectRegionFromHeaders({ 'fly-region': 'fra' }), 'fra');
  assert.equal(detectRegionFromHeaders({ 'cf-ray': '7d8f3a-IAD' }), 'cf-iad');
  assert.equal(detectRegionFromHeaders({}), undefined);
});

test('normalizeHeaders — Fetch Headers + plain object', () => {
  // Plain object
  assert.deepEqual(
    normalizeHeaders({ 'Request-Id': 'abc', 'X-Other': 'xyz' }),
    { 'request-id': 'abc', 'x-other': 'xyz' }
  );
  // Headers-like (Web Headers shape)
  const headers = new Map<string, string>([
    ['Request-Id', 'abc'],
    ['Content-Type', 'application/json'],
  ]) as unknown as { forEach: (cb: (v: string, k: string) => void) => void };
  // Native Map iterates as Map entries; forEach signature for headers is (value, key).
  // Provide a wrapper to mimic Fetch Headers behavior:
  const fakeHeaders = {
    forEach(cb: (v: string, k: string) => void) {
      (headers as unknown as Map<string, string>).forEach((value, key) => cb(value, key));
    },
  };
  assert.deepEqual(
    normalizeHeaders(fakeHeaders),
    { 'request-id': 'abc', 'content-type': 'application/json' }
  );
});
